/**
 * The order the matrix registers its cells in, and so the order the
 * scheduler starts them. Reversing it changes which cells overlap, which is
 * what the gate's second legacy baseline needs to expose routing that
 * depends on the schedule. Only the mocked replay orchestrator sets it: a
 * live run keeps the matrix order.
 */
const CELL_ORDER_ENV = "AA_ROUTER_INTEGRATION_CELL_ORDER";

type CellOrder = "matrix" | "reversed";

function cellOrderFrom(environment: NodeJS.ProcessEnv): CellOrder {
  const value = environment[CELL_ORDER_ENV]?.trim();
  if (value === undefined || value === "" || value === "matrix") {
    return "matrix";
  }
  if (value !== "reversed") {
    throw new Error(
      `${CELL_ORDER_ENV} must be matrix or reversed, not ${value}`,
    );
  }
  if (
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${CELL_ORDER_ENV} applies only to an orchestrated mocked replay`,
    );
  }
  return "reversed";
}

function orderedCells<Cell>(cells: readonly Cell[], order: CellOrder) {
  return order === "reversed" ? [...cells].reverse() : [...cells];
}

export { CELL_ORDER_ENV, cellOrderFrom, orderedCells };
export type { CellOrder };
