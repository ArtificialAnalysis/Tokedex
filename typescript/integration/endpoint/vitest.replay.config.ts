// The mocked replay on the self-host gateway, by AA_ROUTER_REPLAY_SCOPE:
// `pnpm integration:endpoint:mocked` from this directory.
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { defineTestProject, runOptions } from "../../vitest.shared.ts";
import { sourceAliases } from "../../vitest.source.ts";
import { ENDPOINT_CONCURRENCY } from "./config/concurrency.ts";

export default defineConfig({
  test: {
    ...runOptions,
    projects: [
      defineTestProject(
        "endpoint:replay-gateway",
        fileURLToPath(new URL(".", import.meta.url)),
        ["replay/scope.replay.test.ts"],
        {
          resolve: { alias: sourceAliases() },
          test: {
            maxConcurrency: ENDPOINT_CONCURRENCY.maxConcurrent,
          },
        },
      ),
    ],
  },
});
