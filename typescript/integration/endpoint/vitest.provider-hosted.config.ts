// Focused, credential-free replay through the self-host gateway with pinned clients.
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { defineTestProject, runOptions } from "../../vitest.shared.ts";

export default defineConfig({
  test: {
    ...runOptions,
    projects: [
      defineTestProject(
        "endpoint:provider-hosted-effort",
        fileURLToPath(new URL(".", import.meta.url)),
        ["replay/provider-hosted-effort.replay.test.ts"],
      ),
    ],
  },
});
