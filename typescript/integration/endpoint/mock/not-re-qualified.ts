import { fixtureId, loadFixtureStore } from "./fixtures.ts";
import { compiledCellFixtures, replayExposure } from "./scope.ts";
import type { Scope } from "./types.ts";
import { isRecord, type Fixture } from "@tokedex/llm-replay";

const codexReason =
  "The retired address's recording does not qualify the replacement's Codex seed/tool/compaction exchanges.";
const fireworksReason =
  "The sealed Fireworks GLM request returned a DeepSeek response; it is not exact Fireworks GLM evidence.";

// Shrink only. Cell, upstream model and each provider/wire/key must all match.
export const NOT_RE_QUALIFIED = [
  {
    cell: "agent-native-compaction::codex-cli::responses::anthropic/claude-haiku-5.5::best_effort",
    model: "claude-haiku-5-5",
    fixtures: [
      "anthropic/messages/agent-seed-tool",
      "anthropic/messages/agent-seed-post-tool",
      "anthropic/messages/agent-seed-summarize",
    ],
    reason: codexReason,
  },
  {
    cell: "agent-native-compaction::codex-cli::responses::google/gemini-3.8-flash::best_effort",
    model: "gemini-3.8-flash",
    fixtures: [
      "google/generate-content/agent-seed-tool",
      "google/generate-content/agent-seed-post-tool",
      "google/generate-content/agent-seed-summarize",
    ],
    reason: codexReason,
  },
  {
    cell: "agent-native-compaction::codex-cli::responses::openai/gpt-6-luna::strict",
    model: "gpt-6-luna",
    fixtures: [
      "openai/responses/agent-seed-tool",
      "openai/responses/agent-seed-post-tool",
      "openai/responses/agent-seed-summarize",
    ],
    reason: codexReason,
  },
  {
    cell: "agent-native-compaction::codex-cli::responses::openai/gpt-6-luna::best_effort",
    model: "gpt-6-luna",
    fixtures: [
      "openai/responses/agent-seed-tool",
      "openai/responses/agent-seed-post-tool",
      "openai/responses/agent-seed-summarize",
    ],
    reason: codexReason,
  },
  {
    cell: "agent-tool-turn::stirrup-agent::chat-completions::z-ai/glm-5.3-flash::strict",
    model: "accounts/fireworks/models/glm-5p3-flash",
    fixtures: ["fireworks/chat-completions/agent-finish"],
    reason: fireworksReason,
  },
  {
    cell: "agent-tool-turn::stirrup-agent::chat-completions::z-ai/glm-5.3-flash::best_effort",
    model: "accounts/fireworks/models/glm-5p3-flash",
    fixtures: ["fireworks/chat-completions/agent-finish"],
    reason: fireworksReason,
  },
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::z-ai/glm-5.3-flash::strict",
    model: "accounts/fireworks/models/glm-5p3-flash",
    fixtures: ["fireworks/chat-completions/agent-finish"],
    reason: fireworksReason,
  },
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::z-ai/glm-5.3-flash::best_effort",
    model: "accounts/fireworks/models/glm-5p3-flash",
    fixtures: ["fireworks/chat-completions/agent-finish"],
    reason: fireworksReason,
  },
] as const;

const sarvamStirrupReason =
  "Stirrup's compaction turns make Sarvam's sarvam-105b fill its 8,192-token output limit (in 3 of 3 live runs, on the tool, summarize or finish turn), and those turns share their fixture keys with Sarvam cells that pass, so replay can't represent the failure.";
const minimaxStirrupReason =
  "MiniMax-M4 Chat ignored tool_choice none on both observed Copilot summary turns, returning a Bash call without text. A Stirrup-shaped recording is not expected to qualify the text-summary contract. The Copilot negative fixture only represents its own request shape. The screened source SHA-256 digests are 6303ff30f88f8f08a37df1e46e2ed563b6918311d2f84ace694cd41aa0ff9cd5 and 62e13ef2bfe1fce3ccd545cd58fb711943815debd160e2cabe2db612186561cb.";

// Each of these cells has all its fixture keys, but the available recordings
// cannot represent its client exchange. Replay reports it as recording debt.
// Shrink only.
export const NOT_REPRESENTABLE = [
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::minimax/minimax-m4::strict",
    model: "MiniMax-M4",
    reason: minimaxStirrupReason,
  },
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::minimax/minimax-m4::best_effort",
    model: "MiniMax-M4",
    reason: minimaxStirrupReason,
  },
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::sarvamai/sarvam-105b::strict",
    model: "sarvam-105b",
    reason: sarvamStirrupReason,
  },
  {
    cell: "agent-native-compaction::stirrup-agent::chat-completions::sarvamai/sarvam-105b::best_effort",
    model: "sarvam-105b",
    reason: sarvamStirrupReason,
  },
] as const;

/**
 * A cell replay doesn't qualify: a NOT QUALIFIED row with its missing
 * coordinates, or a NOT REPRESENTABLE row, which names none.
 */
export function notReQualified(
  cellId: string,
):
  | { cell: string; model: string; fixtures: readonly string[]; reason: string }
  | undefined {
  const missing = NOT_RE_QUALIFIED.find(({ cell }) => cell === cellId);
  if (missing !== undefined) return missing;
  const row = NOT_REPRESENTABLE.find(({ cell }) => cell === cellId);
  return row === undefined ? undefined : { ...row, fixtures: [] };
}

/** Keep the full required inventory. Only the exact authorized gaps may be
 * missing or wrong-model, and no other gap on an undispatched cell is hidden. */
export async function checkRequalification(
  scope: Scope,
  store?: Readonly<Record<string, Fixture>>,
) {
  const needs = compiledCellFixtures(scope);
  const tuples = new Map(needs.map(({ tuple }) => [fixtureId(tuple), tuple]));
  const fixtures = store ?? (await loadFixtureStore([...tuples.values()]));
  const pending = new Set<string>();
  for (const { cellId, model, tuple } of needs) {
    const id = fixtureId(tuple);
    const row = notReQualified(cellId);
    const fixture = fixtures[id];
    const authorized =
      row?.model === model && row.fixtures.some((key) => key === id);
    const coordinatesMatch =
      fixture?.provider === tuple.provider &&
      fixture.wire === tuple.wire &&
      fixture.key === tuple.key;
    if (authorized) {
      const response = fixture?.responses[model];
      const fireworks = tuple.provider === "fireworks";
      if (
        coordinatesMatch &&
        response?.status === 200 &&
        (!fireworks ||
          (isRecord(response.body) && response.body.model === model))
      ) {
        throw new Error(
          `Exact recording ${cellId} ${id}/${model} exists; shrink the NOT QUALIFIED list`,
        );
      }
      const wrongModel = "accounts/fireworks/models/deepseek-v4p1-flash-1017";
      const wrong = fixture?.responses[wrongModel];
      if (
        fireworks &&
        (!coordinatesMatch ||
          response !== undefined ||
          wrong?.status !== 200 ||
          !isRecord(wrong.body) ||
          wrong.body.model !== wrongModel)
      ) {
        throw new Error(
          `Expected the preserved Fireworks wrong-model evidence at ${id}`,
        );
      }
      if (!fireworks && fixture !== undefined) {
        throw new Error(
          `Unexpected recording at ${id}/${model}; review the NOT QUALIFIED list`,
        );
      }
      pending.add(`${cellId}\0${id}`);
    } else if (
      fixture === undefined ||
      (row !== undefined &&
        (!coordinatesMatch || fixture.responses[model]?.status !== 200))
    ) {
      throw new Error(`Unqualified recording ${cellId} ${id}/${model}`);
    }
  }
  for (const cellId of scope.cellIds) {
    for (const id of notReQualified(cellId)?.fixtures ?? []) {
      if (!pending.has(`${cellId}\0${id}`)) {
        throw new Error(
          `NOT QUALIFIED coordinate no longer required: ${cellId} ${id}; shrink the list`,
        );
      }
    }
  }
  const replayScope = {
    ...scope,
    cells: scope.cells.filter(({ id }) => !notReQualified(id)),
  };
  return { fixtures, exposure: await replayExposure(replayScope, fixtures) };
}
