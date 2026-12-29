# Live Conformance Guidelines

An unpublished package for credential-free conformance testing.

## Code Review Rules

- Follow a case from the independent inventory through sharding to its recorded result. Check that the built artifact actually received the request. Flag missing cases counted as covered, a failed relay mistaken for a provider refusal or an offline path that can reach a paid provider.
- Check cancellation during a follow-up and a retry. Work already started must stay within the authorised scope and budget. A timeout or skipped call supplies no proof of compatibility.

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
pnpm exec vitest run packages/_live-conformance/src/<path>.test.ts                              # framework, scoreboard, baseline, harness units
pnpm exec vitest run --project self-host:post-sdk built-node-cli.<rest of the file name>        # needs packages/gateway/dist/cli.js
pnpm exec vitest run --project self-host:post-sdk built-docker-image.<rest of the file name>    # needs Docker; slow
```

- The package project excludes `src/post-sdk/**`, which is its own project. CI runs the Node artifact files in one job and the Docker artifact files in another, so run one only to reproduce its failure.
- Each Docker artifact file builds `docker/gateway.Dockerfile` in its `beforeAll`. `TOKEDEX_TEST_GATEWAY_IMAGE=<tag>` reuses an image you have already built.
- A gateway start costs far more than a case, so cases that only send requests share one gateway per file and run one at a time, each on its own inference key: `registerSharedBuiltCli` for the built CLI, `registerSharedDockerGatewayV2` for the image, which also shares one relay sidecar per file and names each call's host relay to it. A case starts its own gateway, and a relay sidecar for each of its calls, only when it tests startup, readiness, the relay's lifecycle or the launcher itself.
- A bare `vitest run` from `typescript/` includes the post-SDK project, Docker files and all. Name the project and a path filter.
- The artifact suites split each inventory across part files named `<variant>.<inventory>-<index>.gateway-artifact.ts`. A part file's name gives its index, and the part files of its inventory beside it give the count (`src/post-sdk/gateway-artifact-parts.ts`), so adding a part means adding its file with the next index. The files must be numbered 1 to the count: a gap fails every part file of the inventory as it loads. Removing the last part leaves no gap, and the remaining files run its entries.
- A secret-named `docker run --env` must appear in the redaction list in `src/post-sdk/built-docker-gateway-v2.ts`.
