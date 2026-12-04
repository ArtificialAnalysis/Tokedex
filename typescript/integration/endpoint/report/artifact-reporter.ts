import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { endpointRunRoots } from "../config/paths.ts";

export default class EndpointArtifactReporter {
  async onTestRunEnd() {
    await reportEndpointArtifacts();
  }
}

export async function reportEndpointArtifacts() {
  const runId = process.env.AA_ROUTER_INTEGRATION_RUN_ID;
  if (!runId) return false;
  let finalized = true;
  const runDirectory = join(endpointRunRoots().artifactRoot, runId);
  const summaryPath = join(runDirectory, "summary.json");
  try {
    await readFile(summaryPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
      throw error;
    finalized = false;
    await mkdir(runDirectory, { mode: 0o700, recursive: true });
    await writeFile(
      summaryPath,
      `${JSON.stringify(
        {
          assertion_failures: 1,
          completed_at: new Date().toISOString(),
          harness_error:
            "Vitest ended before the endpoint integration harness finalized",
          run_id: runId,
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
  console.log(`\nEndpoint integration artifacts: ${runDirectory}`);
  return finalized;
}
