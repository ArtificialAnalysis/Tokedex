import { fixtureId, loadFixtureStore } from "./fixtures.ts";
import { compiledCellFixtures, replayExposure } from "./scope.ts";
import type { Scope } from "./types.ts";
import type { Fixture } from "@tokedex/llm-replay";

// Every remaining unqualified cell has recordings that cannot represent its exchange.
export const NOT_RE_QUALIFIED: readonly {
  cell: string;
  model: string;
  fixtures: readonly string[];
  reason: string;
}[] = [];

const sarvamStirrupReason =
  "Stirrup's compaction turns make Sarvam's sarvam-105b fill its 8,192-token output limit (in 3 of 3 live runs, on the tool, summarize or finish turn), and those turns share their fixture keys with Sarvam cells that pass, so replay can't represent the failure.";
// Each of these cells has all its fixture keys, but the available recordings
// cannot represent its client exchange. Replay reports it as recording debt.
// Shrink only.
export const NOT_REPRESENTABLE = [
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
 * missing, and no other gap on an undispatched cell is hidden. */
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
      if (coordinatesMatch && response?.status === 200) {
        throw new Error(
          `Exact recording ${cellId} ${id}/${model} exists; shrink the NOT QUALIFIED list`,
        );
      }
      if (fixture !== undefined) {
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
