# Self-host distribution tests

Vitest tests of what an operator installs: the production gateway image, the
Compose stacks, the Helm chart and the gateway package tarball.

| Project | Files | Needs |
| --- | --- | --- |
| `self-host` | `compose/` (quick start, shared-state replicas, and the smoke checks against stub gateways), `image/` (the production image's entrypoint smoke), `helm/`, plus `packages/gateway/test/package-artifact.test.ts` and `packages/gateway-dashboard/test/operations-documentation.test.mjs` | Docker with Compose; `helm` on `PATH`; `pnpm build:refs` (and `pnpm build:gateway-dashboard` for the package artifact) |
| `self-host:docker` | `docker/`: the image verifier's own tests and the in-container modules, with fake containers | nothing beyond install |
| `self-host:post-sdk` | `packages/_live-conformance/src/post-sdk/`: the harness unit tests (`*.test.ts`) and the built Node CLI and Docker image runs (`*.gateway-artifact.ts`) | `pnpm build:refs`, and Docker for the image runs |

From `typescript/`, after `pnpm install` and `pnpm build:refs`:

```sh
pnpm exec vitest run --project self-host integration/self-host/helm
pnpm exec vitest run --project self-host integration/self-host/compose/quick-start.test.ts
pnpm exec vitest run --project self-host integration/self-host/image
pnpm exec vitest run --project self-host:docker
pnpm exec vitest run --project self-host:post-sdk built-node-cli.
```

The image suite invokes the same verifier as the public Tokedex tag release.

The Compose stacks publish the documented host port 4000, so they run one at a
time and need it free. A failed stack leaves `docker compose ps` and its logs in
`$TOKEDEX_SELF_HOST_DIAGNOSTICS` (default: the system temporary directory's
`tokedex-self-host-diagnostics`).

The documentation recipes run against an image you build first:

```sh
docker buildx build --load -f ../docker/gateway.Dockerfile -t tokedex-docs:local ..
TOKEDEX_TEST_GATEWAY_IMAGE=tokedex-docs:local pnpm exec vitest run --project self-host packages/gateway-dashboard/test/operations-documentation.test.mjs
```
