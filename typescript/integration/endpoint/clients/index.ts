import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CELL_WORKSPACE_PREFIX,
  EPHEMERAL_REMOVE_OPTIONS,
} from "../config/paths.ts";
import { MatrixError } from "../errors.ts";
import { executeClaude } from "./claude.ts";
import { executeCodex } from "./codex.ts";
import { executeCopilot } from "./copilot.ts";
import { executeCurlScenario } from "./curl.ts";
import {
  executeHeadlessAgent,
  isHeadlessAgentClient,
} from "./headless-agents.ts";
import { executeStirrup } from "./stirrup.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";
async function executeCell(cell: MatrixCell, context: ExecutionContext) {
  if (cell.client === "curl") return executeCurlScenario(cell, context);
  const home = await mkdtemp(join(context.temporaryRoot, `${cell.client}-`));
  await mkdir(join(home, "codex"), { recursive: true, mode: 0o700 });
  await mkdir(join(home, "claude"), { recursive: true, mode: 0o700 });
  await mkdir(join(home, "copilot"), { recursive: true, mode: 0o700 });
  await mkdir(join(home, "stirrup"), { recursive: true, mode: 0o700 });
  // The client's working directory sits outside the checkout (the home is
  // inside it, under .local): a client finds AGENTS.md files and git state by
  // walking up from its working directory and puts them in every request.
  const workspace = await mkdtemp(join(tmpdir(), CELL_WORKSPACE_PREFIX));
  try {
    if (context.toolReceipt !== undefined)
      await writeFile(
        join(workspace, "result.txt"),
        context.toolReceipt + "\n",
        { mode: 0o600, flag: "wx" },
      );
    if (cell.client === "codex-cli")
      return await executeCodex(cell, context, home, workspace);
    if (cell.client === "claude-cli")
      return await executeClaude(cell, context, home, workspace);
    if (cell.client === "copilot-cli")
      return await executeCopilot(cell, context, home, workspace);
    if (cell.client === "stirrup-agent" || cell.client === "stirrup")
      return await executeStirrup(cell, context, home, workspace);
    if (isHeadlessAgentClient(cell.client))
      return await executeHeadlessAgent(
        cell.client,
        cell,
        context,
        home,
        workspace,
      );
    throw new MatrixError(`no executor for ${cell.client}`);
  } finally {
    await rm(home, EPHEMERAL_REMOVE_OPTIONS);
    await rm(workspace, EPHEMERAL_REMOVE_OPTIONS);
  }
}

export { executeCell };
