import {
  isCompactionScenario,
  PHASED_COMPACTION_SCENARIO,
} from "../matrix/cells.ts";
import { isRecord } from "./types.ts";
import { randomUUID } from "node:crypto";

import { COPILOT_SHELL_TOOL } from "../config/client-tools.ts";
import {
  COMPACTION_OUTPUT_LIMIT_BYTES,
  COMPACTION_TIMEOUT_MS,
  PROCESS_TIMEOUT_MS,
} from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import {
  boundedClientEvidence,
  clientLimitationEvidence,
  copilotAgentEvidence,
  eventLabel,
  hasProviderUsage,
  jsonEvents,
} from "../scenarios/agent-events.ts";
import {
  clientCompactionSeedCount,
  clientCompactionSeedPrompt,
  compactionSeedPrompt,
  toolPrompt,
} from "../scenarios/prompts.ts";
import {
  completedCopilotCompaction,
  copilotCompactionContract,
} from "../scenarios/copilot-compaction.ts";
import { assertCompactedToolCustody } from "../scenarios/tool-custody.ts";
import { clientEnvironment } from "./environment.ts";
import { runProcess } from "./process.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";
function copilotProtocolEnvironment(
  cell: MatrixCell,
  context: ExecutionContext,
) {
  if (cell.protocol === "messages")
    return {
      COPILOT_PROVIDER_BASE_URL: context.baseUrl,
      COPILOT_PROVIDER_TYPE: "anthropic",
      COPILOT_PROVIDER_MODEL_ID: "claude-sonnet-4",
      COPILOT_PROVIDER_WIRE_MODEL: cell.slug,
    };
  return {
    COPILOT_PROVIDER_BASE_URL: `${context.baseUrl}/v1`,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
    COPILOT_PROVIDER_WIRE_API:
      cell.protocol === "responses" ? "responses" : "completions",
    COPILOT_PROVIDER_WIRE_MODEL: cell.slug,
  };
}

/** The arguments every Copilot invocation of a cell shares. */
function copilotArguments({
  workspace,
  reasoningEffort,
  compaction,
}: {
  workspace: string;
  reasoningEffort: string | undefined;
  compaction: boolean;
}) {
  return [
    "-C",
    workspace,
    "--no-auto-update",
    "--no-bash-env",
    "--no-color",
    "--no-custom-instructions",
    "--disable-builtin-mcps",
    "--no-ask-user",
    "--no-remote",
    "--no-remote-export",
    "--output-format=json",
    "--secret-env-vars=COPILOT_PROVIDER_BEARER_TOKEN",
    "--allow-tool=shell(printf)",
    "--deny-tool=write",
    ...(reasoningEffort ? [`--effort=${reasoningEffort}`] : []),
    // A compaction cell offers the model only Copilot's shell tool.
    ...(compaction ? [`--available-tools=${COPILOT_SHELL_TOOL}`] : []),
  ];
}

/**
 * Copilot's `session.error` event, the last thing it prints before exiting
 * on a failed turn.
 */
function copilotTerminalFailure(line: string): boolean {
  try {
    const event: unknown = JSON.parse(line);
    return isRecord(event) && event.type === "session.error";
  } catch {
    return false;
  }
}

async function executeCopilot(
  cell: MatrixCell,
  context: ExecutionContext,
  home: string,
  workspace: string,
) {
  const phased = cell.scenario === PHASED_COMPACTION_SCENARIO;
  if (phased && context.mockReplayDiagnostics !== true) {
    throw new MatrixError("phased compaction requires verified mocked replay");
  }
  const compaction = isCompactionScenario(cell.scenario);
  const commonArgs = copilotArguments({
    workspace,
    reasoningEffort: context.reasoningEffort,
    compaction,
  });
  // Each invocation's own events, so each must end on its own result.
  const invocations: ReturnType<typeof jsonEvents>[] = [];
  const run = (prompt: string, sessionArgs: string[], runContext = context) => {
    return runProcess(
      context.copilotBin,
      ["-p", prompt, ...commonArgs, ...sessionArgs],
      {
        cwd: workspace,
        env: {
          ...clientEnvironment(runContext, cell, home),
          ...copilotProtocolEnvironment(cell, context),
        },
        processTimeoutMs: compaction
          ? COMPACTION_TIMEOUT_MS
          : PROCESS_TIMEOUT_MS,
        maxOutputBytes: compaction ? COMPACTION_OUTPUT_LIMIT_BYTES : undefined,
        terminalFailureEvent: copilotTerminalFailure,
        secrets: [context.apiKey],
        signal: context.signal,
      },
    ).then((result) => {
      invocations.push(jsonEvents(result.output));
      return result;
    });
  };
  let events;
  let contractAssertions = {};
  if (compaction) {
    const sessionId = randomUUID();
    const seed = await run(
      clientCompactionSeedPrompt(context, "copilot-cli", 0, 24),
      [`--session-id=${sessionId}`],
    );
    const seedEvents = jsonEvents(seed.output);
    if (
      !seedEvents.some((event) => isRecord(event) && event.type === "result")
    ) {
      throw new MatrixError(
        "Copilot context-filling turn did not create a resumable session",
        {
          clientOutput: boundedClientEvidence(
            "copilot-cli",
            "context-filling turn did not complete",
            seedEvents,
          ),
        },
      );
    }
    for (
      let seedIndex = 1;
      seedIndex < clientCompactionSeedCount(context, "copilot-cli", 3);
      seedIndex += 1
    ) {
      const continuedSeed = await run(
        clientCompactionSeedPrompt(context, "copilot-cli", seedIndex, 24),
        [`--resume=${sessionId}`],
      );
      seedEvents.push(...jsonEvents(continuedSeed.output));
    }
    if (phased) {
      try {
        const window = context.advertisedContextWindow;
        if (!Number.isSafeInteger(window) || window! <= context.contextWindow)
          throw new Error(
            "authoritative continuation context window is unavailable",
          );
        const compacted = await run(
          compactionSeedPrompt(context.contextWindow, 24, 128),
          [`--resume=${sessionId}`],
        );
        seedEvents.push(...jsonEvents(compacted.output));
        if (!completedCopilotCompaction(seedEvents))
          throw new Error("native compaction did not complete successfully");
        const resumed = await run(toolPrompt(), [`--resume=${sessionId}`], {
          ...context,
          contextWindow: window!,
        });
        const continuationEvents = jsonEvents(resumed.output);
        contractAssertions = {
          ...copilotCompactionContract(seedEvents, continuationEvents),
          ...(await assertCompactedToolCustody(context)),
        };
        events = [...seedEvents, ...continuationEvents];
      } catch (error) {
        throw new MatrixError("Copilot phased compaction contract failed", {
          classification: "client_execution_failure",
          clientOutput: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      const resumed = await run(toolPrompt(), [`--resume=${sessionId}`]);
      events = [...seedEvents, ...jsonEvents(resumed.output)];
    }
  } else {
    const result = await run(toolPrompt(), []);
    events = jsonEvents(result.output);
  }
  const { compactionObserved, finalAnswerObserved, toolObserved } =
    copilotAgentEvidence(events);
  const providerUsageObserved = hasProviderUsage(events);
  if (!toolObserved || !finalAnswerObserved)
    throw new MatrixError("Copilot did not complete the required tool turn", {
      clientOutput: boundedClientEvidence(
        "copilot-cli",
        "native shell completion or post-tool final answer was absent",
        events,
      ),
      gatewayAttempted: providerUsageObserved,
      providerDispatched: providerUsageObserved,
    });
  if (compaction && !compactionObserved)
    throw new MatrixError(
      "Copilot native automatic compaction was not observed",
      {
        clientOutput: boundedClientEvidence(
          "copilot-cli",
          "native automatic compaction event was absent",
          events,
          // Checked above: the required tool turn and its answer completed.
          { tool_turn: true, final_answer: true },
          // Copilot resumes its session and never repeats a run.
          clientLimitationEvidence(invocations, 0),
        ),
        gatewayAttempted: providerUsageObserved,
        providerDispatched: providerUsageObserved,
      },
    );
  return {
    assertions: {
      tool_observed: true,
      compaction_observed: compactionObserved,
      ...contractAssertions,
    },
    client_events: events.map(eventLabel).filter(Boolean),
  };
}

export { copilotArguments, copilotTerminalFailure, executeCopilot };
