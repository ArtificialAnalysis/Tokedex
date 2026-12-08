import { join } from "node:path";

import { isCompactionScenario } from "../matrix/cells.ts";
import { smokeEnvironment } from "./process.ts";
import type { ExecutionContext, MatrixCell } from "./types.ts";
function clientEnvironment(
  context: ExecutionContext,
  cell: MatrixCell,
  home: string,
) {
  return {
    ...smokeEnvironment(),
    AA_ROUTER_MATRIX_KEY: context.apiKey,
    ANTHROPIC_AUTH_TOKEN: context.apiKey,
    ANTHROPIC_BASE_URL: context.baseUrl,
    ANTHROPIC_CUSTOM_HEADERS: `x-tokedex-fidelity-policy: ${cell.fidelity}`,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: cell.slug,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Claude Code applies its context-token override only to a model it does
    // not recognize, and reads an auto-compact window below 100k as 100k. A
    // recognized model's window is held at that floor and compacts at 1% of
    // it, so a seeded session compacts when it resumes, as an unrecognized
    // model's does at the cell's own window.
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "1",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(context.contextWindow),
    ...(cell.scenario === "agent-native-compaction"
      ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048" }
      : {}),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    COPILOT_AUTO_UPDATE: "false",
    COPILOT_HOME: join(home, "copilot"),
    COPILOT_OFFLINE: "true",
    COPILOT_PROVIDER_BEARER_TOKEN: context.apiKey,
    COPILOT_PROVIDER_HEADERS: `x-tokedex-fidelity-policy: ${cell.fidelity}`,
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: isCompactionScenario(cell.scenario)
      ? "512"
      : "4096",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: String(context.contextWindow),
    COPILOT_PROVIDER_TRANSPORT: "http",
  };
}

export { clientEnvironment };
