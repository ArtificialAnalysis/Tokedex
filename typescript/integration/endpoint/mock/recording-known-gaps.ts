import knownGaps from "./recording-known-gaps.json" with { type: "json" };
import { isRecord } from "@tokedex/llm-replay";
import { isReasoningToolCell, type MatrixCell } from "../matrix/cells.ts";
import type { CompiledRoute } from "../targets/compiled-route.ts";
import { cellFixtureKeys, cellRoute } from "./scope.ts";
import type { Scope } from "./types.ts";
import { compiledWire } from "./providers.ts";
import { notReQualified } from "./not-re-qualified.ts";
import {
  decodeOpenAiChatResponse,
  OPENAI_CHAT_PROFILE,
} from "../../../packages/codecs/dist/openai-chat/index.js";
import {
  openAiCompatibleHost,
  reviewedHostConventions,
} from "../../../packages/providers/openai-compatible/dist/hosts.js";
import {
  coordinateId,
  type RecordingCoordinate,
  type RecordingCoverPolicy,
} from "./recording-cover-policy.ts";

/** Temporary replay debt only. Required matrix and recording cover stay intact. */
export function reasoningToolReplayDebt(
  cell: MatrixCell,
  route: CompiledRoute | undefined,
  gaps: readonly (RecordingCoordinate & { reason?: string })[] = knownGaps,
) {
  if (!isReasoningToolCell(cell)) return [];
  return gaps.filter(
    (gap) =>
      gap.wire === "chat-completions" &&
      ["agent-tool", "agent-post-tool"].includes(gap.key) &&
      route?.deployments.some((deployment) => {
        const wire = compiledWire(deployment);
        return (
          wire.provider === gap.provider &&
          wire.wire === gap.wire &&
          deployment.upstreamModelId === gap.model
        );
      }),
  );
}

/**
 * Every reviewed known gap a cell's replay would need: its reasoning-tool debt,
 * and each gap for a recording that does not exist (any key but agent-tool,
 * whose gaps are missing reasoning in a recording that does) when the cell
 * sends that key on a route serving that provider, wire and model. A gap whose
 * recording appears fails fixture validation as resolved, so this never hides
 * a cell that has its fixtures.
 */
export function replayDebt(
  cell: MatrixCell,
  route: CompiledRoute | undefined,
  gaps: readonly (RecordingCoordinate & { reason?: string })[] = knownGaps,
) {
  const keys: readonly string[] = cellFixtureKeys(cell);
  const missing = gaps.filter(
    (gap) =>
      gap.key !== "agent-tool" &&
      keys.includes(gap.key) &&
      route?.deployments.some((deployment) => {
        const wire = compiledWire(deployment);
        return (
          wire.provider === gap.provider &&
          wire.wire === gap.wire &&
          deployment.upstreamModelId === gap.model
        );
      }),
  );
  return [
    ...new Set([...reasoningToolReplayDebt(cell, route, gaps), ...missing]),
  ];
}

/** The scope replay dispatches: cells with reviewed recording debt stay out. */
export function withoutReplayDebt(scope: Scope): Scope {
  return {
    ...scope,
    cells: scope.cells.filter(
      (cell) => replayDebt(cell, cellRoute(scope, cell)).length === 0,
    ),
  };
}

/** Recorded reasoning is evidence; serve-time templating must never invent it. */
export function hasRecordedReasoning(
  provider: string,
  wire: string,
  body: unknown,
) {
  if (wire !== "chat-completions" || !isRecord(body)) return false;
  const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
  const message = isRecord(choice) ? choice.message : undefined;
  // A host that answers in content chunks (Mistral's thinking chunks) carries
  // its reasoning in the content array, which only its conventions can read.
  if (
    !isRecord(message) ||
    (typeof message.reasoning !== "string" &&
      typeof message.reasoning_content !== "string" &&
      !Array.isArray(message.content))
  )
    return false;
  // Match the compiled transport: a reviewed host's conventions (for example
  // usage counters that are not predicted outputs) and exact aliases, since
  // disagreement is invalid evidence, not missing reasoning a known-gap row
  // could excuse.
  const host = openAiCompatibleHost(provider);
  const decoded = decodeOpenAiChatResponse(
    body,
    {
      profile: OPENAI_CHAT_PROFILE,
      publicResponseIdFor: () => "recording-evidence",
    },
    {
      ...(host === undefined ? {} : reviewedHostConventions(host)),
      exactReasoningAliases: true,
    },
  );
  return decoded.responses[0]!.output.some(
    (item) =>
      item.type === "reasoning" &&
      item.content.some((part) => part.text.trim().length > 0),
  );
}

/** Evidence debt changes severity at fixture validation, never cover authority. */
export function checkRecordingEvidence(
  policy: RecordingCoverPolicy,
  present: ReadonlySet<string>,
  gaps: readonly (RecordingCoordinate & { reason?: string })[] = knownGaps,
  reasoningPresent: ReadonlySet<string> = new Set(),
  warn: (message: string) => void = console.warn,
) {
  const checked = policy.check(present);
  const missing = [
    ...checked.missing,
    ...policy.requiredReasoning
      .filter((id) => present.has(id) && !reasoningPresent.has(id))
      .map(
        (id) =>
          `missing required reasoning recording ${id}: ${(policy.reasons[id] ?? []).join("; ")}`,
      ),
  ];
  const knownMissing = new Set<string>();
  const resolved: string[] = [];
  for (const gap of gaps) {
    const id = coordinateId(gap);
    if (!policy.required.includes(id)) {
      warn(
        `STALE NON-REQUIRED KNOWN RECORDING GAP ${id}: shrink mock/recording-known-gaps.json; not an evidence exception`,
      );
      continue;
    }
    const diagnostic = missing.find((entry) =>
      entry.startsWith(
        `${gap.key === "agent-tool" ? "missing required reasoning recording" : "missing assigned or protected recording"} ${id}:`,
      ),
    );
    if (diagnostic) {
      knownMissing.add(diagnostic);
      warn(
        `KNOWN RECORDING GAP ${id}: ${gap.reason ?? "reviewed evidence debt"}; remains required`,
      );
    } else if (
      !missing.some((entry) =>
        entry.startsWith(`missing assigned or protected recording ${id}:`),
      )
    ) {
      resolved.push(
        `resolved known recording gap ${id}: shrink mock/recording-known-gaps.json`,
      );
    }
  }
  // A NOT QUALIFIED coordinate stays required and is reported, never passed.
  // Only coordinates whose every protecting cell lists that model and key
  // qualify; an exact recording asks the list to shrink.
  for (const id of policy.required) {
    const [provider, wire, key, model] = JSON.parse(id) as string[];
    const reasons = policy.reasons[id] ?? [];
    const rows = reasons.map((reason) =>
      reason.startsWith("protected ")
        ? notReQualified(reason.slice("protected ".length))
        : undefined,
    );
    if (
      rows.length === 0 ||
      !rows.every(
        (row) =>
          row !== undefined &&
          row.model === model &&
          row.fixtures.some((entry) => entry === `${provider}/${wire}/${key}`),
      )
    )
      continue;
    const diagnostic = missing.find((entry) =>
      entry.startsWith(`missing assigned or protected recording ${id}:`),
    );
    if (diagnostic) {
      knownMissing.add(diagnostic);
      warn(`NOT QUALIFIED ${id}: ${rows[0]!.reason}; remains required`);
    } else
      resolved.push(
        `exact recording ${id} exists; shrink the NOT QUALIFIED list in mock/not-re-qualified.ts`,
      );
  }
  return {
    extras: checked.extras,
    missing: [
      ...missing.filter((entry) => !knownMissing.has(entry)),
      ...resolved,
    ],
    known: [...knownMissing],
  };
}
