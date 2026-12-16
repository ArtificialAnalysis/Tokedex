# TypeScript Workspace Guidelines

## Package Architecture

The SDK and the gateway converge on `@tokedex/engine`:

- `tokedex` (`packages/sdk`) is the public SDK. Its embedded `Router` serves compiled authority through the engine's `serveCompiled` session, like the gateway. It exposes native Responses, Messages, Chat Completions, Gemini, model discovery and Batch resources; gateway mode sends the same operations over HTTP. Caller-routed execution (`createRouter({ routes })`) is imported from `@tokedex/core`.
- `@tokedex/gateway` is the self-host HTTP and control-plane gateway (`packages/gateway/AGENTS.md`), with the dashboard (`@tokedex/gateway-dashboard`, `packages/gateway-dashboard/AGENTS.md`) embedded in its build. `@tokedex/gateway-http` is the gateway's HTTP layer, published for other hosts of the engine.
- `@tokedex/cli` is the admin CLI (`tokedex` / `tdx`); read `packages/cli/AGENTS.md` before changing it.

`@tokedex/engine` owns dialect handling, deployment planning, routing policies, execution seams and continuation/health ports. `@tokedex/core` owns canonical IR execution, the provider interface and call lifecycle, retries, hooks and sinks. `@tokedex/codecs` translates canonical and vendor wire formats; packages under `packages/providers/` perform provider transport. Keep gateway behavior out of the engine, and provider or dialect behavior out of core.

The engine portability fence (`packages/engine/src/boundary.test.ts`) admits only `@tokedex/core`, `@tokedex/codecs`, `@tokedex/provider-configuration`, the provider packages and relative engine imports; HTTP frameworks, `node:` modules, the SDK, the gateway and persistence drivers are refused. The gateway request path likewise must not import `@tokedex/adapter-postgres`, `@tokedex/adapter-redis`, `pg`, `kysely` or `ioredis`; `packages/gateway/src/runtime/backends.ts` is the composition root for those adapters.

## State & Configuration

Use interfaces instead of binding runtime code to storage:

- The engine owns the health replication and continuation interfaces.
- `@tokedex/ports` owns the config store, audit journal, observability, access store, spend ledger, spend alert, blob and queue interfaces and their conformance suites.
- `@tokedex/adapter-postgres` and `@tokedex/adapter-redis` implement the self-host backends.

Provider authority is compiled offline. `catalogue/` holds the compiled outputs, `@tokedex/provider-configuration` the catalogue and compiled-configuration boundaries, `@tokedex/provider-runtime-config` the projection for runtime use, and `@tokedex/provider-runtime-assets` packages it for the SDK and gateway (`packages/provider-runtime-assets/scripts/sync-compiled-authority.mjs` runs on install and on every build; the build's `--validate` checks in full unless `TOKEDEX_AUTHORITY_VALIDATION` is `worker`, which skips the recompile, or `none`, which only splits, for CI jobs that trust a full run elsewhere). A full `--validate` also writes `generated/build-validated.v1.json`, which names the compiled document and model metadata it proved by content digest. A Node process (the SDK `Router`, the gateway) checks every installed section against its own seal on first read, then takes the build's complete validation, Group admission and authoring compile for exactly the bytes that record names; with the placeholder that any other build, install or failed validation leaves, or with bytes the record does not name, it runs them itself. A compiled authority or stored catalogue a caller supplies is validated in full, with one exception: content deep-equal, as a whole, to what is installed stands on the installed proof. The gateway returns its installed snapshot for such a compiled document (`packages/gateway/src/compiled/installed-authority.ts`), and the build's compiled document for a stored source closure equal to the installed authoring, when the build recorded that compile (`packages/gateway/src/compiled/authoring.ts`). Runtime code consumes compiled artifacts and must not query production or silently invent missing authority. Do not hand-edit `catalogue/`, `packages/provider-runtime-config/generated/`, `packages/provider-runtime-assets/generated/` or `*.generated.ts`: they come from the maintainers' catalogue tooling (root `AGENTS.md`, **The Model Catalogue**). `pnpm check:provider-runtime-config` checks that the runtime projection matches the catalogue.

Per-model and per-provider facts come from the compiled catalogue; runtime code holds no hand-maintained tables of them and no quoted catalogue model ids. The maintainers' model-literal check scans `packages/` on every change, so a model id that slips in here fails it.

Enforce [capability fidelity](../AGENTS.md#capability-fidelity) in the shared engine before selection and every retry. Preserve the [ordinary coding agent setup](../AGENTS.md#coding-agent-compatibility). Check both the gateway and embedded SDK with `pnpm exec vitest run --project parity:gateway --project parity:typescript`. Include native, translated, refused, streaming and continued requests.

## Commands & Change-Specific Validation

From `typescript/`, after `pnpm install` and `pnpm build:refs` (tests load workspace packages from their built `dist`; rerun it after changing a compiled dependency):

```sh
# Rerun the reported test, then its whole file, then its project.
pnpm exec vitest run packages/engine/src/boundary.test.ts -t 'test name or regex'
pnpm exec vitest run packages/engine/src/boundary.test.ts
pnpm exec vitest run --project @tokedex/engine
```

A file path picks its project; `--project` repeats. Vitest strips types without checking them, so run `pnpm typecheck:tests` after editing tests (`pnpm typecheck:examples` after editing `examples/`). `pnpm lint:only` runs ESLint over the workspace and the image verifiers in `../docker/`. The root `AGENTS.md` **Validation Loop** lists the few-minute checks to run before a push; CI runs the rest. When CI reports a failure, return to this loop on the failing file.

- Gateway change: `--project @tokedex/gateway` (its built-CLI files are slow; run the one you need). `--project @tokedex/gateway:database` starts its own Postgres and Redis containers through Testcontainers, one database per file, and needs only a local Docker; a gateway test that reads `TOKEDEX_TEST_DATABASE_URL` or `TOKEDEX_TEST_REDIS_URL` belongs to it automatically (`packages/gateway/vitest.database-tests.ts`). The compiled secret-leak gate is `--project @tokedex/gateway:canary`.
- Dashboard browser change: `pnpm build:gateway-dashboard && pnpm build:refs`, then `pnpm -C packages/gateway-dashboard exec playwright test --project <suite>`. `packages/gateway-dashboard/playwright.config.mjs` lists the suites; each boots its own built gateway. `node packages/gateway-dashboard/scripts/docs-screenshots.mjs` retakes the docs site's dashboard screenshots.
- Engine boundary change: include `packages/engine/src/boundary.test.ts` and the affected package tests.
- CLI change: `--project @tokedex/cli` and `pnpm --filter @tokedex/cli run prepublishOnly`, which need gitleaks 8.30.1, `fish` and `zsh`; `packages/cli/AGENTS.md` has the setup and the files the CLI generates.
- Stream lifecycle change (commitment, fallback, terminal errors, early-return cleanup, stored turns): the shared scenarios in `packages/engine/src/serving/stream-lifecycle.fixtures.ts` run in `packages/sdk/src/compiled-router.test.ts`, `packages/gateway/src/compiled/stream-lifecycle.test.ts`, and in other hosts of the engine. Add a scenario there rather than to one host, and register it by name in the SDK test, whose completeness check fails until you do; a host's known failure is a todo naming its reason.
- State port or adapter change: `--project @tokedex/adapter-postgres --project @tokedex/adapter-redis --project @tokedex/gateway:database`, on the same Testcontainers services.
- Canonical or gateway behavior change: regenerate the conformance vectors (`pnpm export:conformance`) and the parity corpus (`pnpm exec vitest run -u --project parity:gateway`) when they move; CI then holds the Python and Rust SDKs to the gateway's goldens (root `AGENTS.md`, **Testing Guidelines**).
- Engine, dialect, routing or continuation change: CI replays the mocked suite through the pinned Codex, Claude Code and Copilot clients on the gateway, so run it locally only to reproduce a failing cell: `AA_ROUTER_REPLAY_SCOPE=<scope> pnpm exec vitest run --config integration/endpoint/vitest.replay.config.ts --project endpoint:replay-gateway`, with the scope the failing test file is named after (`non-agent`, `agent-tool`, `compaction`, `deepinfra-reasoning-tool`, or `continuation-loss`), adding `-t '<cell id regex>'` for one cell. `pnpm test:endpoint-integration` runs only the suite's offline unit tests (project `@tokedex/_endpoint-integration`). Replay allows client version drift unless `AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS=1`, which CI sets; a Homebrew build ahead of `integration/endpoint/clients/pins.json` reddens cells unrelated to your change, so set that flag or point `AA_ROUTER_CODEX_BIN`, `AA_ROUTER_CLAUDE_BIN` and `AA_ROUTER_COPILOT_BIN` at the pinned builds. The suite has its own `pnpm typecheck` and prettier `pnpm lint` in `integration/endpoint/`; its README covers targets and recording.
- Self-host change (image, Compose, Helm, documented recipes): `--project self-host <path>` runs one area, such as `integration/self-host/helm`; its files run one at a time because the Compose stacks publish fixed host ports. `--project self-host:docker` is the image verifier's units, and `--project self-host:post-sdk` the post-SDK harness (`packages/_live-conformance/src/post-sdk/`).

`pnpm build:refs` prepares runtime references and dashboard DTOs without a frontend export. `pnpm build` and `pnpm test` also build the dashboard export (`pnpm build:gateway-dashboard`), as must the artifact, browser and release commands that need it, before compiling gateway references. Dashboard preparation reuses an export only while its source, documentation, dependency and toolchain inputs, and complete output bytes match.

The endpoint suite's `vitest.live.config.ts` makes real provider calls. It needs separate approval, reviewed caps and evidence destinations. Never run it because provider credentials are present. Once a run is approved, export the provider keys for the selected cells.

## Vitest Projects

The root `vitest.config.ts` collects every project: each package's `vitest.config.ts` (named after the package) and its `vitest.<kind>.config.ts` siblings (`@tokedex/gateway:database`, `@tokedex/gateway:canary`, `parity:gateway`, `parity:typescript`, and `self-host:post-sdk` in `packages/_live-conformance/src/post-sdk/`), the projects under `integration/` (`@tokedex/_endpoint-integration`, `self-host`, `self-host:docker`, `self-host:release`, which runs the release-tooling tests in `../scripts/`), `eslint`, and the tooling tests in `scripts/` (`scripts`). These run with `--config` instead: the endpoint replays (`integration/endpoint/vitest.replay.config.ts`) and live runs (`integration/endpoint/vitest.live.config.ts`), the dashboard's agent-client check (`packages/gateway-dashboard/vitest.clients.config.mts`, `pnpm -C packages/gateway-dashboard test:clients`) and the cross-language SDK runtime tooling (`../scripts/sdk-runtime/vitest.config.mts`, project `sdk-runtime`, which also needs the Python and Rust SDKs built; see `../scripts/sdk-runtime/AGENTS.md`).

Every config merges `vitest.shared.ts`: one process per file (except `parity:gateway`, whose config says why its workers keep their modules from one file to the next), a 5-minute test and hook ceiling (a hang ceiling, not a speed watchdog), `maxWorkers` from `AA_TEST_CONCURRENCY`, the gateway hermeticity setup (`packages/gateway/src/test-setup.fixtures.ts`), and workspace packages loaded natively from `dist`.

- `packages/ports/src/conformance` is the one exception to "no `node:test`": it ships as the public `@tokedex/ports/conformance` export, so its source stays as it is. The preset aliases `node:test` to `vitest.node-test.ts` and keeps `dist/conformance/` out of native loading, so the suites register under Vitest whether a test imports them from source or by package name; `packages/ports/src/conformance-from-dist.test.ts` proves the second.
- A new test-only Vitest project must not add a `package.json`, which would change the frozen `pnpm-lock.yaml`; root devDependencies resolve from every package.
- Generated committed files are file snapshots; `vitest run -u` on the owning project rewrites them (the table in the root `AGENTS.md` **Testing Guidelines**).
