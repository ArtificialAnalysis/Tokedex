import type { CompiledGroupPublicReason } from "@tokedex/engine";
import type { TargetKind } from "../targets/types.ts";

export function immutablePolicy<T>(value: T): T {
  const snapshot = structuredClone(value);
  const freeze = (record: unknown): void => {
    if (record === null || typeof record !== "object") return;
    for (const child of Object.values(record)) freeze(child);
    Object.freeze(record);
  };
  freeze(snapshot);
  return snapshot;
}

/**
 * One cell judged differently on some targets: why, and what shows it. Every
 * list below holds these, so a reason travels with its cell and a record
 * reaches only the targets it names.
 */
type CellRecord = Readonly<{
  cellId: string;
  targets: readonly TargetKind[];
  reason: string;
  evidence: string;
  /**
   * The date (YYYY-MM-DD) its cells were first excluded from the gate's
   * judgement, so a reviewer can see how long each has gone unjudged.
   */
  since: string;
  /**
   * On a compiled pin, the refusal legacy answered the cell with, when legacy
   * ran it rather than leaving it unrun. compiled-exclusions exempts the pin
   * only where every compared legacy row is that refusal.
   */
  legacyRefusal?: "expected_fidelity_rejection";
}>;

function cellRecords(
  judgement: Omit<CellRecord, "cellId">,
  cellIds: readonly string[],
): CellRecord[] {
  return cellIds.map((cellId) => Object.freeze({ ...judgement, cellId }));
}

/**
 * Pins on the compiled targets. A compiled pin needs compiled evidence.
 */
const COMPILED_PINNED_CELLS: readonly CellRecord[] = Object.freeze([
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Stirrup 0.2.0 repeats the shell command after Chat Completions compaction on Ministral 3 8B, even when the recap records its success and leaves the finish call pending. The same model completes the ordinary tool turn. Revisit when Stirrup finishes after compaction without repeating the command.",
      evidence:
        "Strict gateway-compiled runs endpoint-2026-12-03T01-04-35-588Z-dbc891bb and endpoint-2026-12-03T01-19-24-495Z-74d14a65: Ministral returned HTTP 200 on every forwarded request and repeated exec_command on 2 of 2 and 4 of 4 turns after compaction, respectively. In both runs, the local recorder's forward-call guard produced the final HTTP 503. The strict ordinary tool-turn run endpoint-2026-12-03T01-18-45-430Z-8ecc4c19 recorded one shell call followed by finish with the marker.",
      since: "2026-12-03",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-8b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-8b-2512::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled", "worker-compiled"],
      reason:
        "Stirrup 0.2.0 repeats the shell command after Chat Completions compaction on Ministral 3 14B and 3B, as it does on 8B. After each recap the model calls exec_command again. Its finish calls land only on Stirrup's summarize turns, which take text alone, so the agent never finishes. Revisit when Stirrup finishes after compaction without repeating the command.",
      evidence:
        "Strict gateway-compiled record run endpoint-2026-12-09T08-02-07-620Z-31c880b9, both cells inconclusive (agent did not finish with the tool marker): Mistral returned HTTP 200 on all 16 (14B) and 24 (3B) forwarded requests, and each model repeated exec_command on 7 of 7 turns after compaction.",
      since: "2026-12-09",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-14b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-14b-2512::best_effort",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-3b-2512::strict",
      "agent-native-compaction::stirrup-agent::chat-completions::mistralai/ministral-3b-2512::best_effort",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "Meta's Messages API returned Muse Ember 1.1's thinking as redacted_thinking on every recorded answer. Chat has no carrier for redacted thinking, so strict refuses each answer by design; best effort drops it and reports provider.degradation.anthropic.redacted_thinking_omitted, and those cells are judged. Revisit when the gateway can hold redacted thinking for a Chat client.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-11T00-52-14-130Z-48ddbff6: Meta returned HTTP 200 with redacted_thinking on every forwarded request, and every Chat cell, strict and best effort, failed as provider_output_projection_failure before the gateway dropped the block under best effort.",
      since: "2026-12-11",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::meta/muse-ember-1.1::strict",
      "agent-tool-turn::stirrup-agent::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-one-shot::curl::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-one-shot::stirrup::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-transcript-replay::curl::chat-completions::meta/muse-ember-1.1::strict",
      "non-agent-transcript-replay::stirrup::chat-completions::meta/muse-ember-1.1::strict",
    ],
  ),
  ...cellRecords(
    {
      targets: ["gateway-compiled"],
      reason:
        "No replayable summary for these cells. Stirrup's requests carry no thinking block, so replay keys them plain, although the gateway sends Qwen4 35B A3B at effort xhigh and the model thinks. Qwen's only Stirrup summarize answer also called Stirrup's finish tool, which a summarize recording must not do. The only Qwen summary recorded on Alibaba's Messages API is Claude Code's, keyed with thinking because Claude Code sends adaptive thinking. The pin is for the missing replay fixture, not for a failure.",
      evidence:
        "Gateway-compiled record run endpoint-2026-12-13T08-31-44-340Z-b7124df1: the best-effort cell passed live. Its one summarize request carried no thinking block, and the gateway sent output_config.effort xhigh; the answer had 1,837 characters of thinking, a 2,651-character summary carrying the tool marker, and a finish call. The strict cell was not run live; its pin extrapolates from the best-effort cell.",
      since: "2026-12-14",
    },
    [
      "agent-native-compaction::stirrup-agent::chat-completions::qwen/qwen4-35b-a3b::best_effort",
      "agent-native-compaction::stirrup-agent::chat-completions::qwen/qwen4-35b-a3b::strict",
    ],
  ),
]);

/**
 * A compiled cell allowed to refuse what legacy served, because the legacy
 * pass rested on a fidelity gap. A client that got an answer from legacy
 * gets a refusal from compiled, so each entry is a change a person
 * approved: `approvedBy` and `approvedOn` name them, and an agent never
 * fills them in.
 *
 * `compiledOutcome` is the exact refusal the compiled row must record: the
 * public error code (not a degradation code: compiled refusals expose none)
 * and every refused path. `degradationCodes` binds too, should a row ever
 * carry codes. An admission refusal that names no path (a declared tool, for
 * one) is matched instead by fragments of its gateway's wording, all of which
 * the row must carry; `publicReason` only lets that row be an admission
 * failure, and isn't compared with it. `clientVersion` is
 * the client version at approval; a run on another version is flagged, not
 * failed.
 */
type ParityException = Readonly<{
  cellId: string;
  targets: readonly TargetKind[];
  legacyOutcome: string;
  compiledOutcome: Readonly<{
    publicErrorCode: string;
    refusedPaths: readonly string[];
    degradationCodes?: readonly string[];
    publicReason?: CompiledGroupPublicReason;
    reasonFragments?: readonly string[];
    /**
     * Instead of a refusal: compiled serves the cell where legacy refused it,
     * and the row lands in this classification with a deployment answering.
     * A row served from a replay fallback still stays red: the disposition's
     * compiled-fallback rule decides that, after the run stamps fallbacks.
     */
    servedClassification?: string;
  }>;
  clientVersion: string;
  reason: string;
  /** What would let compiled serve the cell under strict, retiring it. */
  revisitWhen: string;
  evidence: string;
  approvedBy: string;
  approvedOn: string;
}>;

// Every approved exception named a cell of a retired router id. None carries
// over to the cell that replaced it: a new exception needs its own approval.
const PARITY_EXCEPTIONS: readonly ParityException[] = Object.freeze([]);

export { COMPILED_PINNED_CELLS, PARITY_EXCEPTIONS };
export type { CellRecord, ParityException };
