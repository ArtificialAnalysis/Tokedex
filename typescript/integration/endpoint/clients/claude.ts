import { randomUUID } from "node:crypto";

import { isRecord } from "./types.ts";

import {
  COMPACTION_OUTPUT_LIMIT_BYTES,
  COMPACTION_TIMEOUT_MS,
  PROCESS_TIMEOUT_MS,
} from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import {
  boundedClientEvidence,
  clientLimitationEvidence,
  claudeAgentEvidence,
  eventLabel,
  hasProviderUsage,
  jsonEvents,
} from "../scenarios/agent-events.ts";
import {
  clientCompactionSeedCount,
  clientCompactionSeedPrompt,
  toolPrompt,
} from "../scenarios/prompts.ts";
import { clientEnvironment, evidenceReading } from "./environment.ts";
import {
  attachClaudeCompactionDiagnostics,
  captureClaudeSessionMetadata,
} from "./claude-session-diagnostics.ts";
import { seedAttempt, shouldReseed, withClientSeed } from "./claude-seed.ts";
import { AgentCliSmokeError, runProcess } from "./process.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";
import type {
  ClaudeSessionSnapshot,
  ClaudeSnapshotPhase,
} from "./claude-session-diagnostics.ts";
import type { CapturedProcessOutput } from "./process.ts";
import type { ClaudeSeedEvidence } from "./claude-seed.ts";

async function executeClaude(
  cell: MatrixCell,
  context: ExecutionContext,
  home: string,
  workspace: string,
) {
  const compaction = cell.scenario === "agent-native-compaction";
  const snapshots: ClaudeSessionSnapshot[] | undefined =
    compaction && context.mockReplayDiagnostics === true ? [] : undefined;
  const commonArgs = [
    "--bare",
    "--disable-slash-commands",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--model",
    cell.slug,
    "--output-format=stream-json",
    "--verbose",
    "--strict-mcp-config",
    "--permission-mode=dontAsk",
    "--tools",
    "Bash",
    "--allowedTools",
    context.toolReceipt === undefined
      ? "Bash(printf *)"
      : "Bash(cat result.txt)",
    ...(context.reasoningEffort ? ["--effort", context.reasoningEffort] : []),
    ...(context.modelSettings === undefined
      ? []
      : [
          "--settings",
          JSON.stringify({
            alwaysThinkingEnabled: context.modelSettings.adaptiveThinking,
          }),
        ]),
    ...(!compaction && context.modelSettings !== undefined
      ? [
          "--system-prompt",
          "Use Bash for the requested command, then answer using its output.",
        ]
      : []),
    ...(compaction
      ? [
          "--system-prompt",
          "You are a native compaction test agent. Follow the user instruction exactly. Reply with READY to inert padding turns. When asked, use Bash exactly once and then report its output.",
          ...(context.reasoningEffort ? [] : ["--effort", "low"]),
        ]
      : []),
  ];
  const captureOutput = context.captureClaudeOutput;
  // Each invocation's own events, so each must end on its own result.
  const invocations: ReturnType<typeof jsonEvents>[] = [];
  const run = (prompt: string, sessionArgs: string[]) => {
    return runProcess(
      context.claudeBin,
      ["--print", prompt, ...commonArgs, ...sessionArgs],
      {
        ...(captureOutput === undefined
          ? {}
          : {
              captureOutput: (output: CapturedProcessOutput) =>
                captureOutput(cell, output),
            }),
        cwd: workspace,
        env: clientEnvironment(context, cell, home),
        processTimeoutMs: compaction
          ? COMPACTION_TIMEOUT_MS
          : PROCESS_TIMEOUT_MS,
        maxOutputBytes: compaction ? COMPACTION_OUTPUT_LIMIT_BYTES : undefined,
        secrets: [context.apiKey],
        signal: context.signal,
      },
    ).then((result) => {
      invocations.push(jsonEvents(result.output));
      return result;
    });
  };
  let events;
  let sessionId: string | undefined;
  const seedEvidence: ClaudeSeedEvidence | undefined = compaction
    ? { attempts: [], reseeds: 0 }
    : undefined;
  const snapshot = async (phase: ClaudeSnapshotPhase) => {
    if (snapshots === undefined || sessionId === undefined) return;
    try {
      snapshots.push(
        await captureClaudeSessionMetadata({ home, phase, sessionId }),
      );
    } catch {
      // Diagnostics never replace the client failure they describe.
    }
  };
  try {
    if (compaction && seedEvidence !== undefined) {
      // Only the seed is ever repeated, and only when the gateway served it
      // but Claude Code persisted no conversation to resume; the judged
      // turns below run once.
      let seedEvents: ReturnType<typeof jsonEvents>;
      do {
        if (seedEvidence.attempts.length > 0) seedEvidence.reseeds += 1;
        const seedSession = randomUUID();
        sessionId = seedSession;
        const recordSeed = async (output: string) => {
          const recorded = jsonEvents(output);
          seedEvidence.attempts.push(
            seedAttempt(
              recorded,
              await captureClaudeSessionMetadata({
                home,
                phase: { kind: "seed", seed_index: 0 },
                sessionId: seedSession,
              }),
            ),
          );
          return recorded;
        };
        let seed;
        try {
          seed = await run(
            clientCompactionSeedPrompt(context, "claude-cli", 0, 32),
            ["--autocompact", "auto", "--session-id", seedSession],
          );
        } catch (error) {
          if (
            error instanceof AgentCliSmokeError &&
            error.output !== undefined
          ) {
            await recordSeed(error.output);
          }
          throw error;
        }
        await snapshot({ kind: "seed", seed_index: 0 });
        seedEvents = await recordSeed(seed.output);
      } while (shouldReseed(seedEvidence));
      if (
        !seedEvents.some(
          (event) =>
            isRecord(event) &&
            event.type === "result" &&
            event.is_error !== true,
        )
      ) {
        throw new MatrixError(
          "Claude Code context-filling turn did not create a resumable session",
          {
            clientOutput: boundedClientEvidence(
              "claude-cli",
              "context-filling turn did not complete",
              seedEvents,
            ),
          },
        );
      }
      for (
        let seedIndex = 1;
        seedIndex < clientCompactionSeedCount(context, "claude-cli", 4);
        seedIndex += 1
      ) {
        const continuedSeed = await run(
          clientCompactionSeedPrompt(context, "claude-cli", seedIndex, 32),
          ["--autocompact", "auto", "--resume", sessionId],
        );
        await snapshot({ kind: "seed", seed_index: seedIndex });
        seedEvents.push(...jsonEvents(continuedSeed.output));
      }
      const resumed = await run(toolPrompt(context.toolReceipt), [
        "--autocompact",
        "auto",
        "--resume",
        sessionId,
      ]);
      events = [...seedEvents, ...jsonEvents(resumed.output)];
    } else {
      const result = await run(toolPrompt(context.toolReceipt), [
        "--no-session-persistence",
      ]);
      events = jsonEvents(result.output);
    }
    const { compactionObserved, finalAnswerObserved, toolObserved } =
      claudeAgentEvidence(
        events,
        evidenceReading(context),
        context.toolReceipt,
      );
    const providerUsageObserved = hasProviderUsage(events);
    if (!toolObserved || !finalAnswerObserved)
      throw new MatrixError(
        "Claude Code did not complete the required tool turn",
        {
          clientOutput: boundedClientEvidence(
            "claude-cli",
            "native Bash use, successful tool result, or post-tool answer was absent",
            events,
          ),
          gatewayAttempted: providerUsageObserved,
          providerDispatched: providerUsageObserved,
        },
      );
    if (compaction && !compactionObserved)
      throw new MatrixError(
        "Claude Code native automatic compaction was not observed",
        {
          clientOutput: boundedClientEvidence(
            "claude-cli",
            "native automatic compaction event was absent",
            events,
            // Checked above: the required tool turn and its answer completed.
            { tool_turn: true, final_answer: true },
            clientLimitationEvidence(invocations, seedEvidence?.reseeds ?? 0),
          ),
          gatewayAttempted: providerUsageObserved,
          providerDispatched: providerUsageObserved,
        },
      );
    return {
      assertions: {
        tool_observed: true,
        compaction_observed: compactionObserved,
      },
      client_events: events.map(eventLabel).filter(Boolean),
      ...(seedEvidence === undefined ? {} : { client_seed: seedEvidence }),
    };
  } catch (error) {
    const failure =
      seedEvidence === undefined ? error : withClientSeed(error, seedEvidence);
    if (snapshots !== undefined) {
      await snapshot({ kind: "failure" });
      attachClaudeCompactionDiagnostics(failure, {
        schema: "aa-router.claude-compaction-diagnostics/v1",
        snapshots,
      });
    }
    throw failure;
  }
}

export { executeClaude };
