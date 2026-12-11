import { join } from "node:path";

import { isCompactionScenario } from "../matrix/cells.ts";
import type { EvidenceReading } from "../scenarios/agent-events.ts";
import { smokeEnvironment } from "./process.ts";
import type { ExecutionContext, MatrixCell } from "./types.ts";
function clientEnvironment(
  context: ExecutionContext,
  cell: MatrixCell,
  home: string,
): Record<string, string | undefined> {
  return {
    ...smokeEnvironment(),
    AA_ROUTER_MATRIX_KEY: context.apiKey,
    ANTHROPIC_AUTH_TOKEN: context.apiKey,
    ANTHROPIC_BASE_URL: context.baseUrl,
    ANTHROPIC_CUSTOM_HEADERS: setupHeader(cell, context).join(": "),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: cell.slug,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Claude Code applies its context-token override only to a model it does
    // not recognize, and reads an auto-compact window below 100k as 100k. A
    // recognized model's window is held at that floor and compacts at 1% of
    // it, so a seeded session compacts when it resumes, as an unrecognized
    // model's does at the cell's own window.
    ...(isCompactionScenario(cell.scenario)
      ? {
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "1",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
        }
      : {}),
    ...(context.modelSettings === undefined
      ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(context.contextWindow) }
      : {}),
    ...(cell.scenario === "agent-native-compaction"
      ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048" }
      : {}),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    COPILOT_AUTO_UPDATE: "false",
    COPILOT_HOME: join(home, "copilot"),
    COPILOT_OFFLINE: "true",
    COPILOT_PROVIDER_BEARER_TOKEN: context.apiKey,
    COPILOT_PROVIDER_HEADERS: setupHeader(cell, context).join(": "),
    ...(context.modelSettings === undefined
      ? {
          // A Responses replay must wait for the checkpoint before the CLI
          // exits, even if the shell finishes while the summary is in flight.
          ...(context.mockReplayDiagnostics &&
          cell.protocol === "responses" &&
          isCompactionScenario(cell.scenario)
            ? {
                COPILOT_BACKGROUND_COMPACTION_THRESHOLD: "0.8",
                COPILOT_BUFFER_EXHAUSTION_THRESHOLD: "0.8",
              }
            : {}),
          // Copilot disables the Messages thinking budget when the output
          // limit is smaller than its 1,024-token minimum.
          COPILOT_PROVIDER_MAX_OUTPUT_TOKENS:
            isCompactionScenario(cell.scenario) && cell.protocol !== "messages"
              ? "512"
              : "4096",
          COPILOT_PROVIDER_MAX_PROMPT_TOKENS: String(context.contextWindow),
        }
      : // The dashboard's Copilot setup states no limits.
        claudeModelEnvironment(cell, context)),
    COPILOT_PROVIDER_TRANSPORT: "http",
  };
}

/**
 * The header an agent's setup adds to every request, name then value: the
 * cell's fidelity policy or, where the setup asks for none, the tag the
 * dashboard's setups send.
 */
function setupHeader(
  cell: Pick<MatrixCell, "client" | "fidelity">,
  { modelSettings }: Pick<ExecutionContext, "modelSettings">,
): readonly [name: string, value: string] {
  const policy =
    modelSettings === undefined ? cell.fidelity : modelSettings.fidelity;
  return policy === undefined
    ? ["x-tokedex-tags", `agent:${cell.client}`]
    : ["x-tokedex-fidelity-policy", policy];
}

/** Claude Code's model settings, as the dashboard's setup states them. */
function claudeModelEnvironment(cell: MatrixCell, context: ExecutionContext) {
  const cap = outputCap(context);
  return {
    ANTHROPIC_DEFAULT_SONNET_MODEL: cell.slug,
    ANTHROPIC_DEFAULT_OPUS_MODEL: cell.slug,
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    CLAUDE_CODE_EFFORT_LEVEL: context.modelSettings?.effort ?? "auto",
    ...(cap === undefined
      ? {}
      : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cap) }),
  };
}

/**
 * The output budget a setup states: the model's, or `fallback`, what the
 * agent asks for when told nothing, but never over half the window, which a
 * provider counts the requested output against.
 */
function outputCap(context: ExecutionContext, fallback?: number) {
  const max = context.modelSettings?.maxOutputTokens ?? fallback;
  return max === undefined
    ? undefined
    : Math.min(max, Math.floor(context.contextWindow / 2));
}

/** A real model's run is read as one; a fixture's as its script. */
function evidenceReading({
  modelSettings,
}: Pick<ExecutionContext, "modelSettings">): EvidenceReading {
  return modelSettings === undefined ? "scripted" : "live";
}

export { evidenceReading, clientEnvironment, outputCap, setupHeader };
