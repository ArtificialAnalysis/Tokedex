# Live Conformance Guidelines

An unpublished package for credential-free conformance testing.

## What Is Here

- `src/framework/`: the plan, authorization, call-budget, controller and evidence primitives. `src/framework/architecture.test.ts` requires them to work on fakes only: no network modules, no `fetch`, no `process.env`, and no provider names or URLs.
- `src/post-sdk/`: the post-SDK gateway-artifact harness, Vitest project `self-host:post-sdk`. It holds:
  - the harness units (`*.test.ts`);
  - offline runs that drive the built Node CLI (`built-node-cli.*.gateway-artifact.ts`) and the built Docker image (`built-docker-image.*.gateway-artifact.ts`).
- `src/in-container/`: modules that use Node built-ins only. They are bundled with esbuild and run inside the gateway containers (key minting, public invoke, egress probe, relay).
- `src/provider-baseline/`: historical declarations; nothing executes. Its archived compiled artifact is pinned by hash: do not regenerate or re-seal it.
- `src/compatibility-scoreboard.ts`: the dialect × provider × feature × runtime matrix, read from the `self-host:post-sdk` JSON report. Its two recorded fixtures in `src/fixtures/compatibility-scoreboard/` are re-recorded together (that directory's README).

## Offline Runs

From `typescript/`, after `pnpm build:refs`:

```sh
pnpm exec vitest run --project @tokedex/_live-conformance                 # framework, scoreboard, baseline
pnpm exec vitest run --project self-host:post-sdk .test.ts                # harness units
pnpm exec vitest run --project self-host:post-sdk built-node-cli.         # needs packages/gateway/dist/cli.js
pnpm exec vitest run --project self-host:post-sdk built-docker-image.     # needs Docker; slow
```

- The package project excludes `src/post-sdk/**`, which is its own project. CI shards the Node and Docker artifact runs by file.
- Each Docker artifact file builds `docker/gateway.Dockerfile` in its `beforeAll`. `TOKEDEX_TEST_GATEWAY_IMAGE=<tag>` reuses an image you have already built.
- A bare `vitest run` from `typescript/` includes the post-SDK project, Docker files and all. Name the project and a path filter.
- The artifact suites split each inventory across part files named `<variant>.<inventory>-<index>.gateway-artifact.ts`; `GATEWAY_ARTIFACT_PARTS` in `src/post-sdk/gateway-artifact-parts.ts` gives each inventory's count, and `gateway-artifact-parts.test.ts` checks the two agree. Adding a part means adding its file and updating the count.
- A secret-named `docker run --env` must appear in the redaction list in `src/post-sdk/built-docker-gateway-v2.ts`.
