/**
 * Cells the suite runs and records without asserting on, so a pin audit can
 * read their rows while nothing gates on them. Only the mocked replay
 * orchestrator sets it.
 */
const REPORT_ONLY_ENV = "AA_ROUTER_INTEGRATION_REPORT_ONLY_CELLS";

function reportOnlyCellsFrom(
  environment: NodeJS.ProcessEnv,
): ReadonlySet<string> {
  const cells = (environment[REPORT_ONLY_ENV] ?? "")
    .split(",")
    .map((cell) => cell.trim())
    .filter((cell) => cell !== "");
  if (
    cells.length > 0 &&
    environment.AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY !== "mocked-replay-v1"
  ) {
    throw new Error(
      `${REPORT_ONLY_ENV} applies only to an orchestrated mocked replay`,
    );
  }
  return new Set(cells);
}

export { REPORT_ONLY_ENV, reportOnlyCellsFrom };
