// The live coding-agent sweep (coding-agents.integration.test.ts), a config of
// its own so no other run calls a provider. From typescript/:
//
//   CODING_AGENT_PAIRS='codex/*@openai' pnpm exec vitest run --config integration/endpoint/vitest.coding-agents.config.ts
import { defineConfig } from "vitest/config";

import { manualVitestOptions } from "../../vitest.manual.mjs";
import { INTEGRATION_ROOT } from "./config/paths.ts";

const report = process.env.CODING_AGENT_REPORT;

export default defineConfig({
  root: INTEGRATION_ROOT,
  envDir: false,
  test: {
    ...manualVitestOptions,
    name: "coding-agents",
    include: ["coding-agents.integration.test.ts"],
    fileParallelism: false,
    // Every pair starts at once and waits its turn in the sweep's own
    // scheduler, which knows how many one host and the machine may run.
    maxConcurrency: 10_000,
    // A pair retries what another attempt could fix itself.
    retry: 0,
    // A hang ceiling, above a pair's wait for its turn and all its attempts.
    testTimeout: 45 * 60_000,
    hookTimeout: 300_000,
    passWithNoTests: false,
    reporters: ["default", ...(report === undefined ? [] : ["json"])],
    ...(report === undefined ? {} : { outputFile: { json: report } }),
  },
});
