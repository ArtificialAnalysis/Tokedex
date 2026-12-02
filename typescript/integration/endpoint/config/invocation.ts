import { existsSync } from "node:fs";
import { join } from "node:path";

import { ARTIFACT_ROOT } from "./paths.ts";
import { integrationRunId } from "../report/run-id.ts";

export function captureEndpointInvocation(nameFilter: string | undefined) {
  const suppliedRunId = process.env.AA_ROUTER_INTEGRATION_RUN_ID?.trim();
  const runId = integrationRunId();
  if (suppliedRunId && existsSync(join(ARTIFACT_ROOT, runId))) {
    throw new Error(
      `run directory for supplied AA_ROUTER_INTEGRATION_RUN_ID ${runId} already exists; unset the variable or pass a fresh id`,
    );
  }
  process.env.AA_ROUTER_INTEGRATION_RUN_ID = runId;
  if (nameFilter !== undefined) {
    process.env.AA_ROUTER_INTEGRATION_NAME_FILTER = nameFilter;
  }
}
