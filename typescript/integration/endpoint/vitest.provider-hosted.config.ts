// Focused, credential-free replays with pinned clients: through the self-host
// gateway, and pinned Codex against a loopback double.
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
      defineTestProject(
        "endpoint:codex-unstated-seed",
        fileURLToPath(new URL(".", import.meta.url)),
        ["replay/codex-unstated-seed.replay.test.ts"],
      ),
    ],
  },
});
