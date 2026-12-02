// The post-SDK gateway-artifact harness, part of the self-host distribution's
// tests (gateway-image.yml): its unit tests (`*.test.ts`) and the offline
// artifact runs that drive the built Node CLI and the built Docker image
// through it (`*.gateway-artifact.ts`). A CI job selects files with a path
// filter, from typescript/:
//   pnpm exec vitest run --project self-host:post-sdk .test.ts
//   pnpm exec vitest run --project self-host:post-sdk built-node-cli. --shard=1/N
//
// Why it lives here: these files import @tokedex/provider-runtime-assets,
// @tokedex/codecs and esbuild, which resolve only through this package's
// (_live-conformance's) manifest. The test tree has no manifest of its own, because one would add an importer to the
// frozen pnpm lockfile. The rest of _live-conformance is live conformance
// tooling with its own project; that project must exclude src/post-sdk/**.
// This config is excluded from the package build (../../tsconfig.json), and
// its presence here is what makes the legacy node:test runner leave these
// files to Vitest.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineTestProject } from '../../../../vitest.shared.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export default defineTestProject('self-host:post-sdk', HERE, ['*.test.ts', '*.gateway-artifact.ts'], {
  test: {
    dir: HERE,
    // node:test ran after hooks in the order they were registered.
    sequence: { hooks: 'list' },
    // The gateway-artifact part files run their cells concurrently when
    // AA_ARTIFACT_CELL_CONCURRENCY is above 1, at most that many at once
    // (artifact-cell-test.ts). They are this project's only concurrent cases.
    ...(process.env.AA_ARTIFACT_CELL_CONCURRENCY === undefined ? {} : { maxConcurrency: Number(process.env.AA_ARTIFACT_CELL_CONCURRENCY) }),
  },
});
