import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isRecord } from "./types.ts";
import { CODEX_COMPACTION, CODEX_STATED_SEED } from "../config/compaction.ts";
import {
  COMPACTION_OUTPUT_LIMIT_BYTES,
  COMPACTION_TIMEOUT_MS,
  PROCESS_TIMEOUT_MS,
} from "../config/timeouts.ts";
import { MatrixError } from "../errors.ts";
import {
  boundedClientEvidence,
  codexAgentEvidence,
  eventLabel,
  hasCompletedUsage,
  jsonEvents,
} from "../scenarios/agent-events.ts";
import {
  CODEX_PADDING_FILE,
  autoCompactTokenLimit,
  codexPaddingPrompt,
  compactionPadding,
  toolPrompt,
} from "../scenarios/prompts.ts";
import {
  codexCompactions,
  codexTruncatedToolOutput,
  compactionGuardFailure,
  watchCompactions,
} from "./codex-rollout.ts";
import {
  CODEX_QUIET_ARGS,
  egressFailure,
  startEgressGuard,
} from "./codex-egress.ts";
import {
  clientEnvironment,
  evidenceReading,
  setupHeader,
} from "./environment.ts";
import { anySignal, runProcess, timedOutMessage } from "./process.ts";
import type { MatrixCell, ExecutionContext } from "./types.ts";

/** Codex's model settings, as the dashboard's setup states them. */
function codexModelArguments({ modelSettings }: ExecutionContext) {
  if (modelSettings === undefined) return [];
  const { effort, reasoningSummary, subAgents } = modelSettings;
  return [
    ...(effort === undefined
      ? []
      : [
          `model_reasoning_effort="${effort}"`,
          `plan_mode_reasoning_effort="${effort}"`,
        ]),
    `model_reasoning_summary="${reasoningSummary}"`,
    'web_search="disabled"',
    ...(subAgents ? [] : ["features.multi_agent=false"]),
  ].flatMap((setting) => ["-c", setting]);
}

async function executeCodex(
  cell: MatrixCell,
  context: ExecutionContext,
  home: string,
  workspace: string,
) {
  const compaction = cell.scenario === "agent-native-compaction";
  const baseArgs = [
    "-a",
    "never",
    "-s",
    "read-only",
    "-m",
    cell.slug,
    "-c",
    'model_provider="aa_local"',
    "-c",
    'model_providers.aa_local.name="AA Router Local"',
    "-c",
    `model_providers.aa_local.base_url="${context.baseUrl}/v1"`,
    "-c",
    'model_providers.aa_local.env_key="AA_ROUTER_MATRIX_KEY"',
    "-c",
    'model_providers.aa_local.wire_api="responses"',
    "-c",
    `model_providers.aa_local.http_headers={${setupHeader(cell, context)
      .map((part) => `"${part}"`)
      .join("=")}}`,
    "-c",
    "model_providers.aa_local.request_max_retries=0",
    "-c",
    "model_providers.aa_local.stream_max_retries=0",
    "-c",
    `model_context_window=${String(context.contextWindow)}`,
    "-c",
    `model_auto_compact_token_limit=${String(autoCompactTokenLimit(context))}`,
    ...(context.reasoningEffort
      ? ["-c", `model_reasoning_effort="${context.reasoningEffort}"`]
      : []),
    ...codexModelArguments(context),
    "-c",
    'shell_environment_policy.exclude=["AA_ROUTER_MATRIX_KEY"]',
    "--disable",
    "remote_compaction_v2",
    ...CODEX_QUIET_ARGS,
    ...(compaction
      ? [
          "-c",
          `tool_output_token_limit=${String(CODEX_COMPACTION.toolOutputTokenLimit)}`,
          "--disable",
          "plugin_sharing",
          "--disable",
          "skill_search",
          "--disable",
          "skill_mcp_dependency_install",
        ]
      : []),
  ];
  const execOptions = [
    "--json",
    "--ignore-rules",
    "--ignore-user-config",
    "--skip-git-repo-check",
  ];
  const codexHome = join(home, "codex");
  const threshold = compaction ? autoCompactTokenLimit(context) : undefined;
  // A seed read Codex cut short leaves the session below its compaction
  // band, whatever it does next; that is the reason to report, not a
  // compaction that never came or never settled.
  const truncationFailure = async () => {
    const original = await codexTruncatedToolOutput(codexHome);
    return original === undefined
      ? undefined
      : new MatrixError(
          `Codex truncated the seed turn's padding read (original ${String(original)} tokens); the compaction band needs all of it`,
          {
            classification: "client_execution_failure",
            gatewayAttempted: true,
            providerDispatched: true,
          },
        );
  };
  const guardFailure = async () => {
    if (threshold === undefined) return undefined;
    const truncated = await truncationFailure();
    if (truncated !== undefined) return truncated;
    const compactions = await codexCompactions(codexHome);
    const failure = compactionGuardFailure(compactions, threshold);
    return failure === undefined
      ? undefined
      : new MatrixError(failure, {
          classification: "client_execution_failure",
          clientCompactions: compactions,
          gatewayAttempted: true,
          providerDispatched: true,
        });
  };
  const run = async (args: string[], stage: string) => {
    const watch =
      threshold === undefined ? undefined : watchCompactions(codexHome);
    const egress = await startEgressGuard(context.baseUrl);
    let result;
    try {
      result = await runProcess(context.codexBin, args, {
        cwd: workspace,
        // Codex lists the skills under $HOME/.agents in every request; the
        // cell's own home keeps the operator's out of what reaches a
        // provider and the compaction floor the same on every machine.
        // Codex needs nothing else from HOME: its config and state live in
        // CODEX_HOME and its key arrives by environment variable.
        env: {
          ...clientEnvironment(context, cell, home),
          HOME: home,
          ...egress.environment,
        },
        processTimeoutMs: compaction
          ? COMPACTION_TIMEOUT_MS
          : PROCESS_TIMEOUT_MS,
        maxOutputBytes: compaction ? COMPACTION_OUTPUT_LIMIT_BYTES : undefined,
        secrets: [context.apiKey],
        signal: anySignal(context.signal, watch?.signal),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A client stopped from outside has no answer of its own to report, so
      // an unsettled compaction is the reason; one that failed by itself
      // (a refused request, say) reports that failure.
      const stopped =
        watch?.signal.aborted === true ||
        context.signal?.aborted === true ||
        message === timedOutMessage(context.codexBin);
      throw (
        (stopped ? await guardFailure() : undefined) ??
        new MatrixError(`Codex ${stage} failed: ${message}`)
      );
    } finally {
      watch?.stop();
      await egress.stop();
    }
    // A run that failed reports its own failure; one that finished still
    // fails if Codex tried to reach anything outside loopback and its target.
    const escaped = egressFailure("Codex", egress.attempts());
    if (escaped !== undefined) {
      throw new MatrixError(escaped, {
        classification: "client_execution_failure",
        clientOutput: escaped,
        gatewayAttempted: true,
      });
    }
    return result;
  };
  let events;
  if (compaction) {
    const seedShape = context.codexSeed ?? CODEX_STATED_SEED;
    await writeFile(
      join(workspace, CODEX_PADDING_FILE),
      compactionPadding(seedShape.paddingChars, seedShape.filler),
    );
    const seed = await run(
      [...baseArgs, "exec", ...execOptions, codexPaddingPrompt(seedShape)],
      "context-filling turn",
    );
    const truncated = await truncationFailure();
    if (truncated !== undefined) throw truncated;
    const seedEvents = jsonEvents(seed.output);
    const threadEvent = seedEvents.find(
      (event) =>
        isRecord(event) &&
        event.type === "thread.started" &&
        typeof event.thread_id === "string",
    );
    const threadId =
      isRecord(threadEvent) && typeof threadEvent.thread_id === "string"
        ? threadEvent.thread_id
        : undefined;
    if (
      threadId === undefined ||
      !seedEvents.some(
        (event) => isRecord(event) && event.type === "turn.completed",
      )
    ) {
      throw new MatrixError(
        "Codex context-filling turn did not create a resumable session",
        {
          clientOutput: boundedClientEvidence(
            "codex-cli",
            "context-filling turn did not complete with a thread id",
            seedEvents,
          ),
          gatewayAttempted: hasCompletedUsage(seedEvents),
          providerDispatched: hasCompletedUsage(seedEvents),
        },
      );
    }
    const resumed = await run(
      [
        ...baseArgs,
        "exec",
        "resume",
        ...execOptions,
        threadId,
        toolPrompt(context.toolReceipt),
      ],
      "post-compaction tool turn",
    );
    events = [...seedEvents, ...jsonEvents(resumed.output)];
  } else {
    const result = await run(
      [
        ...baseArgs,
        "exec",
        ...execOptions,
        "--ephemeral",
        toolPrompt(context.toolReceipt),
      ],
      "tool turn",
    );
    events = jsonEvents(result.output);
  }
  const unsettled = await guardFailure();
  if (unsettled !== undefined) throw unsettled;
  const compactions = compaction ? await codexCompactions(codexHome) : [];
  const compactionEvidence = compaction
    ? { clientCompactions: compactions }
    : {};
  const compactionObserved = compactions.length > 0;
  const { finalAnswerObserved, toolObserved } = codexAgentEvidence(
    events,
    evidenceReading(context),
    context.toolReceipt,
  );
  const completedUsage = hasCompletedUsage(events);
  if (!toolObserved || !finalAnswerObserved)
    throw new MatrixError("Codex did not complete the required tool turn", {
      clientOutput: boundedClientEvidence(
        "codex-cli",
        "native tool execution or post-tool final answer was absent",
        events,
      ),
      ...compactionEvidence,
      gatewayAttempted: completedUsage,
      providerDispatched: completedUsage,
    });
  if (compaction && !compactionObserved)
    throw new MatrixError(
      "Codex native automatic compaction was not observed",
      {
        clientOutput: boundedClientEvidence(
          "codex-cli",
          "native automatic compaction event was absent",
          events,
        ),
        ...compactionEvidence,
        gatewayAttempted: completedUsage,
        providerDispatched: completedUsage,
      },
    );
  return {
    assertions: {
      tool_observed: toolObserved,
      tool_evidence: "native_item",
      compaction_observed: compactionObserved,
    },
    client_events: events.map(eventLabel).filter(Boolean),
    ...(compaction ? { client_compactions: compactions } : {}),
  };
}

export { executeCodex };
