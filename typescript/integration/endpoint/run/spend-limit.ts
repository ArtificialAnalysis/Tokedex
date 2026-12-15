import type { AgentCharge } from "./agent-cost.ts";

export type SpendSummary = {
  pricedUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  errorsWithoutUsage: number;
  searchUnits: number;
  searchFeeUsd: number;
  unpricedSearchUnits: number;
};

export function emptySpend(): SpendSummary {
  return {
    pricedUsd: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    errorsWithoutUsage: 0,
    searchUnits: 0,
    searchFeeUsd: 0,
    unpricedSearchUnits: 0,
  };
}

/**
 * Running estimates reserve budget until a task finishes. After an unpriced
 * completion we cannot bound the remaining budget. Failed provider attempts
 * without usage are counted separately from both free and unpriced usage.
 */
export class SpendLimit {
  readonly #budgetUsd: number;
  readonly #running = new Set<{ estimateUsd: number }>();
  #finished = Promise.withResolvers<void>();
  readonly #summary = emptySpend();

  constructor(budgetUsd: number) {
    this.#budgetUsd = budgetUsd;
  }

  get summary(): SpendSummary {
    return { ...this.#summary };
  }

  record({
    costUsd,
    hasUsage,
    failed,
    searchUnits,
    searchFeeUsd,
  }: AgentCharge) {
    const totals = this.#summary;
    if (costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0) {
      totals.pricedUsd += costUsd;
      totals.pricedCalls++;
    } else if (failed && !hasUsage && !searchUnits) {
      totals.errorsWithoutUsage++;
    } else {
      totals.unpricedCalls++;
    }
    totals.searchUnits += searchUnits;
    if (searchFeeUsd === undefined) totals.unpricedSearchUnits += searchUnits;
    else totals.searchFeeUsd += searchFeeUsd;
  }

  async run<T>(estimateUsd: number, task: () => Promise<T>): Promise<T> {
    while (!this.#fits(estimateUsd)) {
      if (this.#running.size === 0)
        throw new Error(
          `not run: it could take the run past its $${String(this.#budgetUsd)} budget`,
        );
      await this.#finished.promise;
    }
    const entry = { estimateUsd };
    this.#running.add(entry);
    try {
      return await task();
    } finally {
      this.#running.delete(entry);
      this.#finished.resolve();
      this.#finished = Promise.withResolvers();
    }
  }

  #fits(estimateUsd: number) {
    if (this.#summary.unpricedCalls || this.#summary.unpricedSearchUnits)
      throw new Error(
        "not run: provider usage was unpriced and the remaining budget is unknown",
      );
    let usd = this.#summary.pricedUsd + estimateUsd;
    for (const running of this.#running) usd += running.estimateUsd;
    return usd <= this.#budgetUsd;
  }
}
