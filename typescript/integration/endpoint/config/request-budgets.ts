import { ENCRYPTED_REASONING_INCLUDE_SCENARIO } from "../scenarios/encrypted-reasoning-include.ts";

// Requests one cell's client may send its target before the harness stops
// the cell. Each sits well above what a green cell of that scenario sends, so
// only a client that keeps re-sending reaches it.
const CELL_REQUEST_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  "agent-native-compaction": 40,
  "agent-native-compaction-phased": 40,
  "agent-tool-turn": 20,
  "non-agent-native-continuation": 4,
  "continuation-loss": 2,
  "direct-group-delayed-tool-result": 4,
  "non-agent-one-shot": 2,
  "non-agent-transcript-replay": 4,
  [ENCRYPTED_REASONING_INCLUDE_SCENARIO]: 1,
});

/**
 * A record scope's tighter budgets, handed to the suite process by the
 * orchestrator. They may only lower a scenario's budget.
 */
const REQUEST_BUDGETS_ENV = "AA_ROUTER_INTEGRATION_REQUEST_BUDGETS";

function requestBudgetsFrom(
  environment: NodeJS.ProcessEnv,
): Readonly<Record<string, number>> {
  const raw = environment[REQUEST_BUDGETS_ENV]?.trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`${REQUEST_BUDGETS_ENV} must map scenarios to budgets`);
  }
  for (const [scenario, budget] of Object.entries(parsed)) {
    const ceiling = CELL_REQUEST_BUDGETS[scenario];
    if (
      ceiling === undefined ||
      !Number.isInteger(budget) ||
      (budget as number) < 1 ||
      (budget as number) > ceiling
    ) {
      throw new TypeError(
        `${REQUEST_BUDGETS_ENV} may only lower a known scenario's budget (${scenario})`,
      );
    }
  }
  return parsed as Readonly<Record<string, number>>;
}

function cellRequestBudget(
  scenario: string,
  overrides: Readonly<Record<string, number>> = requestBudgetsFrom(process.env),
) {
  const budget = overrides[scenario] ?? CELL_REQUEST_BUDGETS[scenario];
  if (budget === undefined) {
    throw new TypeError(`no request budget for scenario ${scenario}`);
  }
  return budget;
}

export {
  CELL_REQUEST_BUDGETS,
  REQUEST_BUDGETS_ENV,
  cellRequestBudget,
  requestBudgetsFrom,
};
