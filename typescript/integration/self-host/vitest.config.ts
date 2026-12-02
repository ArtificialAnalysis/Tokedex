// The self-host distribution: the production image and its entrypoint
// (image/), the Compose stacks (compose/), the Helm chart (helm/), the gateway
// package artifact and the documented backup, recovery and HTTPS recipes. Run
// one area with a path filter, from typescript/:
//   pnpm exec vitest run --project self-host integration/self-host/helm
//
// The package artifact and recipe tests stay beside the packages they check,
// in packages/gateway/test/ and packages/gateway-dashboard/test/; this project
// runs them because they need a complete build or a built image.
//
// Sibling projects with their own configs, kept out of this one:
// - self-host:docker (docker/): the image verifier's unit tests;
// - self-host:post-sdk: the post-SDK harness and its Node and Docker artifact
//   runs, configured in packages/_live-conformance/src/post-sdk/.
import { configDefaults } from 'vitest/config';

import { defineTestProject, TYPESCRIPT_ROOT } from '../../vitest.shared.ts';

export default defineTestProject('self-host', TYPESCRIPT_ROOT, [
  'integration/self-host/**/*.test.ts',
  'packages/gateway/test/package-artifact.test.ts',
  'packages/gateway-dashboard/test/operations-documentation.test.mjs',
], {
  test: {
    // A project found through the root config's `projects` glob is rooted at
    // its config's directory, so the files are found from the workspace root.
    dir: TYPESCRIPT_ROOT,
    exclude: [...configDefaults.exclude, 'integration/self-host/docker/**'],
    // Each file owns its own stack, image or chart render, and the Compose
    // stacks publish fixed host ports, so files run one at a time.
    fileParallelism: false,
    sequence: { hooks: 'list' },
  },
});
