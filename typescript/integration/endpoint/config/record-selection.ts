export const RECORD_SELECTION_ENV = "AA_ROUTER_INTEGRATION_RECORD_SELECTION";
export type RecordSelection = {
  slugs: readonly string[];
  cellIds: readonly string[];
};

/** Internal child contract; the orchestrator strips any ambient selection. */
export function recordSelectionFrom(
  environment: NodeJS.ProcessEnv,
): RecordSelection | undefined {
  const raw = environment[RECORD_SELECTION_ENV];
  if (raw === undefined) return undefined;
  const value = JSON.parse(raw) as RecordSelection;
  const list = (input: unknown): input is string[] =>
    Array.isArray(input) &&
    input.length > 0 &&
    input.every((entry) => typeof entry === "string" && entry.length > 0) &&
    new Set(input).size === input.length;
  if (!value || !list(value.slugs) || !list(value.cellIds))
    throw new Error("invalid explicit record selection");
  if (
    value.cellIds.some(
      (id) =>
        id.split("::").length !== 5 || !value.slugs.includes(id.split("::")[3]),
    )
  )
    throw new Error("record cell is outside explicit Groups");
  return value;
}

export function selectRecordCells<T extends { id: string }>(
  cells: readonly T[],
  selection: RecordSelection | undefined,
): readonly T[] {
  if (!selection) return cells;
  const selected = selection.cellIds.map((id) => {
    const cell = cells.find((cell) => cell.id === id);
    if (!cell) throw new Error(`unknown explicit record cell: ${id}`);
    return cell;
  });
  return selected;
}
