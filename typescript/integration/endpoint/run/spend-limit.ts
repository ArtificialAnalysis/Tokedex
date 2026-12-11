/**
 * Runs paid tasks within a budget. A running task's estimated cost counts as
 * spent, since the calls it makes report theirs only as they end: a task that
 * doesn't fit waits for the running ones, and is refused once none is left.
 */
export class SpendLimit {
  readonly #budgetUsd: number;
  readonly #running = new Set<{ estimateUsd: number }>();
  #finished = Promise.withResolvers<void>();
  #spentUsd = 0;

  constructor(budgetUsd: number) {
    this.#budgetUsd = budgetUsd;
  }

  get spentUsd() {
    return this.#spentUsd;
  }

  record(usd: number) {
    this.#spentUsd += usd;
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
    let usd = this.#spentUsd + estimateUsd;
    for (const running of this.#running) usd += running.estimateUsd;
    return usd <= this.#budgetUsd;
  }
}
