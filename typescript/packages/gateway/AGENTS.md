# Self-Host Gateway Guidelines

`@tokedex/gateway` is the self-host gateway: the OpenAI- and Anthropic-compatible data plane over the engine's `serveCompiled`, the control plane, user management, observability, and the `tokedex-gateway` binary. `typescript/AGENTS.md` covers its boundaries with the engine and the adapters. `docs/` describes the internals:
- `docs/credential-custody.md`, `docs/self-host.md` (what Postgres and Redis hold, what replicas share), `docs/hardening.md`, `docs/virtual-keys.md`, `docs/user-management/`;

## Code Review Rules

- Exercise a route as a less privileged user in two workspaces. Check reads, previews, exports and mutations against the same resource scope. Try a role change, reset or expiry between review and commit, including during sign-in and key rotation. Flag lost restrictions, self-extension, stale approvals and disclosure of inaccessible resources. Check declarative keys separately from store mode.
- Trace one request through admission, retries, cancellation, settlement and reporting across a budget rollover. Reconcile reservations with actual billable attempts. Count reasoning, cache reads and writes by lifetime, tier changes and hosted tool fees exactly once. Check missing usage stays distinguishable from zero, and historical repricing uses the original provider, model and time. Flag quota bypass or double charging.
- Try upgrading a supported older store with local edits, then interrupt and restart. Check the reviewed digest still covers the applied change, recovery preserves settings and audit history, and unavailable required backends or key custody cannot produce a ready gateway. Check the packaged service with its real volume permissions.

## Layout

- `src/compiled/`: the HTTP app around `serveCompiled` (`app.ts`), store and declarative composition, the admin intent API and operator models (`src/compiled/README.md`). The parity corpus's reference driver lives in `src/compiled/parity/`.
- `src/auth/`: request-path credentials: the master-key verifier, access tokens (`tokedex_ik_…` API keys, `mk` management keys), virtual keys (`vk`) and the verifier root.
- `src/access/`: user management. The route table and its single gate (`route-table.ts`, `control-gate.ts`, `contract/routes.ts`); the `/control/v1` and `/auth/v1` planes, sessions, workspaces and spend alerts; and the embedded SQLite stores.
- `src/control-plane/`: the unversioned `/control` router, the audited mutation coordinator and journal, credential and KEK custody, master-key provisioning and rotation, the setup wizard, and root assembly (`assemble.ts`).
- `src/limits/`, `src/pricing/`, `src/observability/`, `src/logging/`, `src/status/`: budget and rate admission, layered pricing, traces and OTLP, the request log line, and `/healthz` and `/readyz`.
- `src/runtime/`: `backends.ts` (embedded, Postgres, Redis, or both, from `createBackendsFromEnv`) and the standalone server (`standalone.ts`).
- `src/admin-cli/` and `src/cli.ts`: the `tokedex-gateway` binary. Admin verbs dispatch first. `--config` runs declarative mode, which is read-only with no control plane or user management. Anything else is store mode: the setup wizard, or `--quickstart` from the root `npm start`, then the standalone server with user management.
- `src/dashboard/` only re-exports `@tokedex/gateway-dashboard`; `test/package-artifact.test.ts` runs in the `self-host` project.

Run `pnpm build:refs` in a clean TypeScript checkout before preparing a tagged release. Versioned packing reuses those outputs and builds the dashboard export. Unversioned `package:tarball` builds its own dependencies.

The published npm package exposes only the executable. The matching CLI launches it with `--local` and requires a complete dashboard. Keep the embedding helpers in the local embedding artifact.

## Request Paths

- **Inference** (`createCompiledGatewayApp` in `src/compiled/app.ts`): request id, then route match, then `authenticate` (store mode accepts only `tokedex_ik_` keys on `/v1`; declarative mode the master verifier and `vk` keys), then `limits.admit` before the body is read, a bounded body read, and `serveCompiled` with the spend meter and tracing as observers.
- **Hot-path isolation.** `src/control-plane/hot-path-isolation.test.ts` proves statically that the inference module graph never imports the journal, mutation coordinator, `access/`, the backends, adapters or their drivers. It also proves at runtime that a blocked journal leaves inference untouched. Keep control-side work off the request path.
- **Control plane.** Every route under `/control`, `/observability` and `/auth` is authorized by one gate from exactly one row of the route table. A row names its access kind (`public`, `ingest`, `cookie`, `principal`), its guard, and whether it is `sessionOnly` (every bearer is refused, the master key included) or needs step-up. Unmatched routes get 403, and a resource the caller can't see gets 404.
  - `src/access/route-coverage.test.ts` fails a handler without a row, middleware under a gated prefix other than its gate, and any GET that writes.
  - A response that carries a secret shown once (a key, an invite or a reset link) sets `reveals` on its row.
  - Presets expand when a key is minted, so redefining one never widens an existing key.
- **Mutations** go through the mutation coordinator: a journaled intent, then prepare, persist and activate, then a terminal event.
- **`HttpRoute` types** (`src/http-types.ts`) are derived from the live registrations and emitted as `dist/http-types.d.ts`; the CLI imports them through a `tsconfig.base.json` path. They are not a package export. `pnpm --filter @tokedex/gateway typecheck:http-types` checks them.

## Secrets and Errors

- Log lines are metadata only: no prompt or completion text (`src/logging/logger.ts`). Internal errors answer with a fixed message and put details in the log (`src/http-errors.ts`); control error codes live in one registry (`src/access/contract/errors.ts`).
- The master key is stored only as a verifier. Provider keys resolve from sealed store values before the environment. Names starting `TOKEDEX_` can neither be stored nor read as provider credentials. Credential envelopes open at boot and fail closed, and KEK custody never silently degrades a tier.
- The admin CLI takes no secret on argv and masks every result, error and warning whole before printing.
- **Sentinel canary.** The project `@tokedex/gateway:canary` (`src/sentinel-canary.test.ts`, `src/sentinel-canary.fixtures.ts`) boots the real binary with sentinel secrets and scans responses, logs, the journal, observability and written files for them. A known exposure has to be argued for and registered with a reason; never widen the scan to make a failure pass.

## Environment

`src/runtime/backends.ts` documents the backend variables and what multiple replicas need (`TOKEDEX_DATABASE_URL`, `TOKEDEX_REDIS_URL`). The others that change behaviour are:
- `TOKEDEX_MASTER_KEY`;
- `TOKEDEX_PUBLIC_URL`;
- `TOKEDEX_STATE_DIR` (default `~/.tokedex`);
- `TOKEDEX_VERIFIER_ROOT`;
- `TOKEDEX_FINGERPRINT_KEY`;
- `TOKEDEX_KEK_CUSTODY`;
- `TOKEDEX_PASSWORD_PEPPER`;
- `TOKEDEX_OBSERVABILITY`;
- `TOKEDEX_PROVIDER_KEY_POOLS_FILE`.

Store mode always runs user management; no variable turns it off.

Apply [capability fidelity](../../../AGENTS.md#capability-fidelity) to every inference API, including [coding agent requests](../../../AGENTS.md#coding-agent-compatibility). In `src/compiled/app.test.ts`, check the outgoing provider request and the disclosure returned to the caller for each affected capability. For hosted search, cover every eligible route. For unsupported requests assert an actionable 422 and no incompatible dispatch, including on fallback and before a stream starts.

## Tests

From `typescript/`, after `pnpm build:refs`:

```sh
pnpm exec vitest run packages/gateway/src/<path>.test.ts [-t '<name regex>']
pnpm exec vitest run packages/gateway/src/compiled/parity.reference.<operation>.test.ts -u   # rewrite that file's goldens in conformance/parity
```

Leave whole projects to CI.

- **Projects.** A test that reads `TOKEDEX_TEST_DATABASE_URL` or `TOKEDEX_TEST_REDIS_URL`, directly or through a fixture it imports, moves to `@tokedex/gateway:database` automatically (`vitest.database-tests.ts`). The canary and the parity reference have their own configs; everything else under `src/` is `@tokedex/gateway`.
- **Built-CLI tests.** Test files spawn `dist/cli.js` through `src/built-cli.fixtures.ts`, whose `assertBuiltCliIsCurrent` refuses a stale build, or through `src/compiled/built-cli.fixtures.ts`, so rerun `pnpm build:refs` after changing the gateway. Each start admits the shipped catalogue, and validates and recompiles it too when the build left no build-validated record (`TOKEDEX_AUTHORITY_VALIDATION` other than full), so a file takes a minute or two; keep a file to a few starts, because the CI job that runs them waits on its longest file. Route coverage and the controller tests also load the dashboard export, which needs `pnpm build:gateway-dashboard`.
- **Hermeticity.** `src/test-setup.fixtures.ts` runs for every project: it pins the fingerprint key and verifier root and refuses any non-loopback `fetch`. A test that injects an environment builds it with `testEnv()` (`src/test-env.fixtures.ts`).
- **Fixtures.** Test helpers are `*.fixtures.ts`, which the build excludes. `src/app.anthropic-thinking-lanes.golden.json` is a frozen fixture that `compiled/app.test.ts` reads.
- **Recorded replies.** `src/access/recorded-replies.test.ts` holds the gateway's replies to the dashboard's recording in `@tokedex/gateway-dashboard`. Change both together.

The package refuses a direct `pnpm pack` or publish (`scripts/forbid-direct-package.mjs`). The released artifacts are the Docker image and the package tarball `scripts/package-tarball.mjs` builds, both covered by CI.
