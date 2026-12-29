# Rust SDK Workspace

The Cargo workspace for the Rust SDK: the `tokedex` crate family under `crates/` and the runnable examples in `examples/` (`tokedex-examples`, never published). The family is versioned and published together; `ARCHITECTURE.md` describes each crate. The SDK is a facade over `tokedex-engine` and serves the same compiled catalogue runtime as the TypeScript SDK, with no route registry of its own; it never imports a gateway.

The shared tests in `conformance/` use TypeScript as the behavior reference. Record an intentional Rust difference as a `rust` skip in `typescript/packages/gateway/src/compiled/parity/skips.fixtures.ts`. `CHANGELOG.md` follows Keep a Changelog: changes collect under **Unreleased**, and a breaking change leads with **Breaking:**.

Apply [capability fidelity](../AGENTS.md#capability-fidelity) to every SDK request, including [coding agent requests](../AGENTS.md#coding-agent-compatibility).

The embedded SDK preserves native hosted search and uses only catalogue-approved translations under `best_effort`. Check each fallback against the original request. Report translations, including any switch from cached to live search. Reject unsupported controls before dispatch. Keep gateway requests intact so the gateway can translate search. Test both modes with the client's usual tools and settings first. Verify documented client changes separately and keep the ordinary result visible.

## Code Review Rules

- Compare the serialized provider request and decoded stream with the shared contract. Check optional fields, unknown native fields, numeric limits and final usage. A typed round trip must not rewrite a native gateway body or bypass embedded admission, including provider pins on Batch.
- Drop a stream while a read or retry is pending. Check spawned work stops and resources are released. For packaging changes check the extracted crate on the minimum supported toolchain without workspace assets.

## Catalogue and Generated Files

`crates/tokedex-catalogue/build.rs` copies `runtime.v1.json`, `provider-facts.v1.json`, `canonical-ir.v1.json` and, when present, `resolved-routers.v1.json` from `../typescript/catalogue/sdk-runtime/` into `OUT_DIR`. A packaged crate has no repository beside it, so `scripts/stage_catalogue.py` copies them into the git-ignored `crates/tokedex-catalogue/packaged/` before `cargo package`; a checkout build always uses the repository's copies. The catalogue itself is never edited here (root `AGENTS.md`, **The Model Catalogue**).

Loading the bundled assets checks everything that detects changed bytes: each section's seal, the links between the runtime, the provider facts and the canonical schema, and the router sidecar's admission. An asset edited without resealing is refused at first use. An engine then serves the bundled catalogue without running its own validation, which is a function of that checked content alone: `tokedex-engine`'s `bundled_catalogue_passes_the_validation_that_serving_it_skips` runs it instead. Keep that test: nothing at run time refuses a consistently sealed bundled catalogue that fails it. An authority that a caller supplies is still validated in full when it is admitted.

`crates/tokedex-codecs/src/public_wire/request_types.rs` and `event_kind.rs` are generated from `conformance/native-wire.v1.json`. Regeneration and drift checks run upstream; never edit them by hand.

## Toolchain

`rust-toolchain.toml` selects stable with rustfmt and Clippy. The minimum supported version is `rust-version = "1.88"` (edition 2024) in `Cargo.toml`. `clippy.toml` raises `large-error-threshold` for `RouterError` and asks for no aggressive `[workspace.lints]` yet. CI sets `RUSTFLAGS=-D warnings`.

Each test process sets up the bundled catalogue and the canonical schemas afresh, so `Cargo.toml` builds registry dependencies and `tokedex-catalogue` optimized in the dev profile. Keep it that way: unoptimized, a full run takes three times as long.

## Test

Tests run under [cargo-nextest](https://nexte.st) (CI pins 0.9.152), one process per test, with the settings in `.config/nextest.toml`. nextest does not run doctests, so run those with Cargo. From `rust/`:

- `cargo nextest run -p <crate> --test <file> <name>` runs one test; `--lib` instead of `--test <file>` picks the unit tests.
- `cargo test -p tokedex --test parity <case id>` replays one case of `conformance/parity`. nextest leaves the corpus out without saying so, because it is the corpus's Rust leg.
- Before a push, `cargo fmt --all --check` and `cargo clippy -p <crate> --all-targets --all-features --locked -- -D warnings` must be clean.

CI also covers the minimum supported version, the doctests and rustdoc. To reproduce a failure there, run `RUSTUP_TOOLCHAIN=1.88.0 cargo nextest run -p <crate> <name>`, `cargo test --doc -p <crate>` or `RUSTDOCFLAGS='-D warnings' cargo doc -p <crate> --all-features --no-deps`.

The `ci` profile defaults to zero retries. nextest reports slow tests and leaves them running. A reviewed flaky test can get one retry through an exact filter in `.config/nextest.toml`. CI lists tests that pass on retry.

### Shared conformance vectors

A suite that reads a shared vector file runs one test per vector case, so a failure names the case and a new case is a new test. These targets set `harness = false` in their crate's `Cargo.toml` and build their tests with [`libtest-mimic`](https://docs.rs/libtest-mimic): `main` loads the vector and registers one `Trial` per case, named after the case's id (for example `behavior::unknown-tool-error`). Add a case to the vector, not to the test. Keep the count or required-case checks that stop an emptied vector file from passing as an empty suite.

A `harness = false` target runs only the trials its `main` registers: a `#[test]` function in it is never run. Register every test in the file.

Files that `conformance/sdk-runtime/export-contract.v1.json` lists as evidence (such as `tokedex-engine/tests/custom_protocols.rs`) are compiled into an aggregate proof crate with the standard harness (`../scripts/sdk-runtime/export-evidence.py`), so they keep `#[test]` functions.

### The packaged crate family

`examples/tests/distribution.rs` builds an isolated consumer crate against the extracted `cargo package` archives and runs it. It needs the archives first, so it is ignored by default:

```sh
python3 scripts/stage_catalogue.py
cargo package --workspace --exclude tokedex-examples --all-features --no-verify --allow-dirty
cargo nextest run -p tokedex-examples --test distribution --run-ignored only
```

`--allow-dirty` is needed in a git checkout: the staged catalogue copies are ignored by git, so Cargo counts them as uncommitted changes.

Package with a current stable Cargo: Cargo 1.88 cannot package crates that depend on one another before they are published. The consumer itself builds on the toolchain that runs the test, so `RUSTUP_TOOLCHAIN=1.88.0` on the last command checks it on the minimum supported version. The module documentation lists the environment variables for another archive directory and for keeping a release candidate.

After preparing the archives, run the packaged transport's real loopback timeout case with `cargo nextest run -p tokedex-examples --test distribution_manual --run-ignored only`.

## Release

`crates-publish.yml` publishes the family on a `v*` tag through `../scripts/publish_crates.py`, which skips crates already published with the same checksum.
