import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { defineTestProject, runOptions } from "../../vitest.shared.ts";
import { ENDPOINT_CONCURRENCY } from "./config/concurrency.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
const concurrency = { maxConcurrency: ENDPOINT_CONCURRENCY.maxConcurrent };

export default defineConfig({
  test: {
    ...runOptions,
    projects: [
      defineTestProject(
        "endpoint:replay",
        root,
        ["replay/*.replay.test.ts", "clients/*.replay.test.ts"],
        {
          test: {
            ...concurrency,
            exclude: [
              "replay/scope.replay.test.ts",
              "replay/continuation-loss-*.replay.test.ts",
              "replay/provider-hosted-effort.replay.test.ts",
              "replay/codex-unstated-seed.replay.test.ts",
            ],
          },
        },
      ),
      defineTestProject(
        "endpoint:continuation-loss",
        root,
        ["replay/continuation-loss-*.replay.test.ts"],
        { test: concurrency },
      ),
    ],
  },
});
