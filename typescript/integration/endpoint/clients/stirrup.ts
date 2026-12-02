import { isRecord } from "./types.ts";
import { join } from "node:path";

import { STIRRUP_DRIVER } from "../config/paths.ts";
import {
  COMPACTION_TIMEOUT_MS,
  PROCESS_TIMEOUT_MS,
} from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import { autoCompactTokenLimit } from "../scenarios/prompts.ts";
import { runProcess, smokeEnvironment } from "./process.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";
async function executeStirrup(
  cell: MatrixCell,
  context: ExecutionContext,
  home: string,
  workspace: string,
) {
  const args = [
    STIRRUP_DRIVER,
    "--base-url",
    context.baseUrl,
    "--model",
    cell.slug,
    "--output-dir",
    join(home, "stirrup"),
    "--protocol",
    cell.protocol,
    "--fidelity",
    cell.fidelity,
    "--scenario",
    cell.scenario,
    "--context-window",
    String(context.contextWindow),
  ];
  if (context.reasoningEffort) {
    args.push("--reasoning-effort", context.reasoningEffort);
  }
  if (cell.scenario === "agent-native-compaction") {
    args.push(
      "--auto-compact-token-limit",
      String(autoCompactTokenLimit(context)),
    );
  }
  const result = await runProcess(context.stirrupPython, args, {
    cwd: workspace,
    env: { ...smokeEnvironment(), AA_ROUTER_STIRRUP_API_KEY: context.apiKey },
    processTimeoutMs:
      cell.scenario === "agent-native-compaction"
        ? COMPACTION_TIMEOUT_MS
        : PROCESS_TIMEOUT_MS,
    secrets: [context.apiKey],
    signal: context.signal,
  });
  const line = result.output
    .split(/\r?\n/u)
    .findLast((entry) => entry.trim().startsWith("{"));
  const payload: unknown = JSON.parse(line ?? "null");
  if (!isRecord(payload) || payload.ok !== true)
    throw new MatrixError("Stirrup scenario did not return success evidence", {
      clientOutput: result.output,
    });
  return {
    assertions: payload.assertions,
    client_version: payload.client_version,
  };
}

export { executeStirrup };
