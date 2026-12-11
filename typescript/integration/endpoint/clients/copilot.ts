import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isCompactionScenario,
  PHASED_COMPACTION_SCENARIO,
} from "../matrix/cells.ts";
import { isRecord } from "./types.ts";
import { randomUUID } from "node:crypto";

import { TOOL_MARKER } from "../config/markers.ts";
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
  completedCopilotCompaction,
  copilotAgentEvidence,
  eventLabel,
  hasProviderUsage,
  jsonEvents,
  type JsonValue,
} from "../scenarios/agent-events.ts";
import {
  clientCompactionSeedCount,
  clientCompactionSeedPrompt,
  compactionSeedPrompt,
  toolPrompt,
} from "../scenarios/prompts.ts";
import { copilotCompactionContract } from "../scenarios/copilot-compaction.ts";
import { assertCompactedToolCustody } from "../scenarios/tool-custody.ts";
import {
  clientEnvironment,
  evidenceReading,
  setupHeader,
} from "./environment.ts";
import { AgentCliSmokeError, runProcess } from "./process.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";
function copilotProtocolEnvironment(
  cell: MatrixCell,
  context: ExecutionContext,
) {
  if (context.modelSettings !== undefined)
    return {
      COPILOT_PROVIDER_BASE_URL: `${context.baseUrl}/v1`,
      COPILOT_MODEL: cell.slug,
    };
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
    // A GPT-5.4 profile makes Copilot request text verbosity even on translated routes.
    COPILOT_PROVIDER_MODEL_ID:
      cell.protocol === "responses" ? cell.slug : "gpt-5.4",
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

/**
 * The exit code Copilot's `result` event announces. It is the last line
 * Copilot prints, before it shuts down and exits with that code.
 */
function copilotAnnouncedExit(line: string): number | undefined {
  try {
    const event: unknown = JSON.parse(line);
    return isRecord(event) &&
      event.type === "result" &&
      Number.isSafeInteger(event.exitCode)
      ? (event.exitCode as number)
      : undefined;
  } catch {
    return undefined;
  }
}

// Headless stdout can close between summarization and checkpoint commit.
// The same session's durable journal records the native terminal event.
async function collectCopilotCheckpoint(
  observed: JsonValue[],
  journalPath: string,
) {
  if (completedCopilotCompaction(observed)) return;
  const journal = jsonEvents(await readFile(journalPath, "utf8"));
  const applied = journal.find(
    (event) =>
      isRecord(event) &&
      event.type === "session.compaction_complete" &&
      isRecord(event.data) &&
      event.data.success === true &&
      event.data.outcome === "applied",
  );
  if (applied) observed.push(applied);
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
  // A chat model can miss the shell turn among the stock tools. On retry,
  // offer only the shell and verify a value absent from the prompt.
  const shellProfile =
    context.retryShellReadback === true &&
    !compaction &&
    cell.protocol === "chat-completions";
  if (shellProfile) {
    const directory = join(home, "copilot");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(directory, "providers.json"),
      JSON.stringify({
        providers: [
          {
            name: "tokedex",
            type: "openai",
            baseUrl: `${context.baseUrl}/v1`,
            wireApi: "completions",
            apiKey: context.apiKey,
            headers: Object.fromEntries([setupHeader(cell, context)]),
          },
        ],
        models: [
          {
            provider: "tokedex",
            id: "shell",
            wireModel: cell.slug,
            maxContextWindowTokens: context.contextWindow,
            capabilities: { supports: { toolCalls: true } },
            systemMessage: {
              mode: "customize",
              sections: {
                tool_instructions: {
                  action: "replace",
                  content:
                    'When a command needs to run, send a structured call to the available tool. The template uses [function_name(argument="value")]. Wait for the tool result before reporting success.',
                },
              },
            },
          },
        ],
      }),
      { mode: 0o600 },
    );
  }
  const commonArgs = copilotArguments({
    workspace,
    reasoningEffort: context.reasoningEffort ?? context.modelSettings?.effort,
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
          ...(shellProfile ? {} : copilotProtocolEnvironment(cell, context)),
        },
        processTimeoutMs: compaction
          ? COMPACTION_TIMEOUT_MS
          : PROCESS_TIMEOUT_MS,
        maxOutputBytes: compaction ? COMPACTION_OUTPUT_LIMIT_BYTES : undefined,
        terminalFailureEvent: copilotTerminalFailure,
        announcedExit: copilotAnnouncedExit,
        secrets: [context.apiKey],
        signal: context.signal,
      },
    ).then((result) => {
      invocations.push(jsonEvents(result.output));
      return result;
    });
  };
  let events;
  let receipt = context.toolReceipt;
  let contractAssertions = {};
  if (compaction) {
    const sessionId = randomUUID();
    // Keep the padding turns below the compaction watermark. A headless seed
    // can otherwise exit with a background summary request still in flight.
    // The judged continuation resumes the session with the induced window.
    const seedContext =
      context.mockReplayDiagnostics &&
      cell.protocol === "chat-completions" &&
      context.advertisedContextWindow !== undefined
        ? { ...context, contextWindow: context.advertisedContextWindow }
        : context;
    const seed = await run(
      clientCompactionSeedPrompt(context, "copilot-cli", 0, 24),
      [`--session-id=${sessionId}`],
      seedContext,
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
        seedContext,
      );
      seedEvents.push(...jsonEvents(continuedSeed.output));
    }
    const journalPath = join(
      home,
      "copilot",
      "session-state",
      sessionId,
      "events.jsonl",
    );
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
        await collectCopilotCheckpoint(seedEvents, journalPath);
        if (!completedCopilotCompaction(seedEvents))
          throw new Error("native compaction did not complete successfully");
        const resumed = await run(
          toolPrompt(context.toolReceipt),
          [`--resume=${sessionId}`],
          {
            ...context,
            contextWindow: window!,
          },
        );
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
      const resumed = await run(toolPrompt(context.toolReceipt), [
        `--resume=${sessionId}`,
      ]);
      events = [...seedEvents, ...jsonEvents(resumed.output)];
      await collectCopilotCheckpoint(events, journalPath);
    }
  } else {
    let prompt = toolPrompt(context.toolReceipt);
    const args: string[] =
      context.toolReceipt === undefined
        ? []
        : ["--allow-tool=shell(cat result.txt)"];
    const readbackSession = shellProfile ? randomUUID() : undefined;
    if (readbackSession !== undefined) {
      receipt = `${TOOL_MARKER}_${randomUUID().slice(0, 8)}`;
      await writeFile(join(workspace, "result.txt"), `${receipt}\n`, {
        mode: 0o600,
      });
      prompt =
        'Read result.txt using [bash(command="cat result.txt", description="Read the result")]. After the shell returns, reply with exactly its output.';
      args.push(
        `--session-id=${readbackSession}`,
        "--model",
        "tokedex/shell",
        `--available-tools=${COPILOT_SHELL_TOOL}`,
        "--allow-tool=shell(cat result.txt)",
      );
    }
    const result = await run(prompt, args).catch((error: unknown) => {
      // Copilot can reject its own stock tool menu before sending even one
      // request. Keep the advertised context limit and run the same shell turn.
      if (
        shellProfile ||
        !(error instanceof AgentCliSmokeError) ||
        !jsonEvents(error.output ?? "").some(
          (event) =>
            isRecord(event) &&
            event.type === "model.compaction_static_context_blocked",
        )
      )
        throw error;
      return run(prompt, [...args, `--available-tools=${COPILOT_SHELL_TOOL}`]);
    });
    events = jsonEvents(result.output);
    if (receipt !== undefined && readbackSession !== undefined) {
      const proof = copilotAgentEvidence(events, "live", receipt);
      if (proof.toolObserved && !proof.finalAnswerObserved) {
        const answer = await run(
          "Report the entire identifier printed by the shell in the previous turn. Then write: 97 is prime.",
          [
            "--model",
            "tokedex/shell",
            `--resume=${readbackSession}`,
            "--available-tools=bash",
          ],
        );
        events.push(...jsonEvents(answer.output));
      }
    }
  }
  const { compactionObserved, finalAnswerObserved, toolObserved } =
    copilotAgentEvidence(events, evidenceReading(context), receipt);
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
  if (compaction && !compactionObserved) {
    const failure = events.flatMap((event) =>
      isRecord(event) &&
      event.type === "session.compaction_complete" &&
      isRecord(event.data) &&
      event.data.success === false &&
      typeof event.data.error === "string"
        ? [event.data.error.replace(/^compaction model call failed: /u, "")]
        : [],
    )[0];
    throw new MatrixError(
      "Copilot native automatic compaction was not observed",
      {
        classification: "client_compaction_unavailable",
        clientOutput: boundedClientEvidence(
          "copilot-cli",
          failure ?? "native automatic compaction event was absent",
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
  }
  return {
    assertions: {
      tool_observed: true,
      compaction_observed: compactionObserved,
      ...contractAssertions,
    },
    client_events: events.map(eventLabel).filter(Boolean),
  };
}

export {
  collectCopilotCheckpoint,
  copilotAnnouncedExit,
  copilotArguments,
  copilotTerminalFailure,
  executeCopilot,
};
