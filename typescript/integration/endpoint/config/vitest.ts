import { defineConfig } from "vitest/config";

import { manualVitestOptions } from "../../../vitest.manual.mjs";
import { sourceAliases } from "../../../vitest.source.ts";
import EndpointArtifactReporter from "../report/artifact-reporter.ts";
import { ENDPOINT_CONCURRENCY } from "./concurrency.ts";
import { nameFilterFromArgv } from "./name-filter.ts";
import { INTEGRATION_ROOT } from "./paths.ts";
import { captureEndpointInvocation } from "./invocation.ts";

/**
 * The live matrix runner's config, used by `vitest.live.config.ts`. `root`
 * names the directory that holds the `endpoint.integration.test.ts` to run.
 */
export function endpointVitestConfig({ root = INTEGRATION_ROOT } = {}) {
  // A supplied AA_ROUTER_INTEGRATION_RUN_ID (the mock orchestrator's handoff)
  // names the artifact directory deterministically; without one a fresh unique
  // id is minted here. A supplied id must be unused: appending a second run's
  // evidence into an existing directory would corrupt it silently.
  // Without this capture the recorded invocation claims every filtered run
  // covered the full suite.
  captureEndpointInvocation(nameFilterFromArgv(process.argv.slice(2)));

  return defineConfig({
    // Environment is supplied explicitly by the coordinator, never by Vite dotenv loading.
    envDir: false,
    resolve: { alias: sourceAliases() },
    test: {
      ...manualVitestOptions,
      exclude: ["**/node_modules/**", "**/dist/**", "**/.local/**"],
      fileParallelism: false,
      hideSkippedTests: true,
      // A hang ceiling, not a speed watchdog: one generous limit for every test and hook (AGENTS.md).
      hookTimeout: 300_000,
      // An exact include keeps unit files such as unit/*.integration.test.ts
      // out of a live run.
      include: ["endpoint.integration.test.ts"],
      maxConcurrency: ENDPOINT_CONCURRENCY.maxConcurrent,
      maxWorkers: 1,
      reporters: ["default", new EndpointArtifactReporter()],
      retry: 0,
      sequence: {
        concurrent: false,
      },
      teardownTimeout: 10 * 60_000,
      testTimeout: 300_000,
    },
    root,
  });
}
