import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { defineTestProject, runOptions } from "../../vitest.shared.ts";
import { sourceAliases } from "../../vitest.source.ts";
import { ENDPOINT_CONCURRENCY } from "./config/concurrency.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
const resolve = { alias: sourceAliases() };
const concurrency = { maxConcurrency: ENDPOINT_CONCURRENCY.maxConcurrent };

export default defineConfig({
  test: {
    ...runOptions,
    projects: [
      defineTestProject("endpoint:replay", root, ["replay/*.replay.test.ts"], {
        resolve,
        test: {
          ...concurrency,
          exclude: [
            "replay/scope.replay.test.ts",
            "replay/continuation-loss-*.replay.test.ts",
          ],
        },
      }),
      defineTestProject(
        "endpoint:continuation-loss",
        root,
        ["replay/continuation-loss-*.replay.test.ts"],
        { resolve, test: concurrency },
      ),
    ],
  },
});
