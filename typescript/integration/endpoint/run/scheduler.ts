export type SchedulerLimits = { maxConcurrent: number; maxPerProvider: number };
/**
 * Upstream models an operation holds while it runs. An exclusive hold keeps
 * every other operation that names one of its models from overlapping it; a
 * shared hold only keeps exclusive holders out.
 */
export type ModelHold = { models: readonly string[]; exclusive: boolean };
export type PendingOperation = {
  maxPerProvider: number;
  modelHold: ModelHold | undefined;
  operation: () => Promise<unknown> | unknown;
  reject: (reason?: unknown) => void;
  resolve: (value: unknown) => void;
  scopes: string[];
};

class ProviderAwareScheduler {
  declare active: number;
  declare activeByProvider: Map<string, number>;
  declare heldModels: Map<string, { exclusive: boolean; holders: number }>;
  declare maxConcurrent: number;
  declare maxPerProvider: number;
  declare pending: PendingOperation[];

  constructor({ maxConcurrent, maxPerProvider }: SchedulerLimits) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new TypeError("maxConcurrent must be a positive integer");
    }
    if (!Number.isSafeInteger(maxPerProvider) || maxPerProvider < 1) {
      throw new TypeError("maxPerProvider must be a positive integer");
    }
    this.maxConcurrent = maxConcurrent;
    this.maxPerProvider = maxPerProvider;
    this.active = 0;
    this.activeByProvider = new Map();
    this.heldModels = new Map();
    this.pending = [];
  }

  run<T>(
    providerScopes: readonly string[],
    operation: () => Promise<T> | T,
    {
      maxPerProvider = this.maxPerProvider,
      modelHold,
    }: { maxPerProvider?: number; modelHold?: ModelHold } = {},
  ): Promise<T> {
    if (!Number.isSafeInteger(maxPerProvider) || maxPerProvider < 1) {
      throw new TypeError(
        "operation maxPerProvider must be a positive integer",
      );
    }
    const scopes = [
      ...new Set(
        providerScopes.filter((provider) => typeof provider === "string"),
      ),
    ].sort();
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        maxPerProvider,
        modelHold:
          modelHold === undefined || modelHold.models.length === 0
            ? undefined
            : {
                models: [...new Set(modelHold.models)].sort(),
                exclusive: modelHold.exclusive,
              },
        operation,
        reject,
        resolve: (value) => resolve(value as T),
        scopes,
      });
      this.drain();
    });
  }

  canStart(
    scopes: readonly string[],
    maxPerProvider: number = this.maxPerProvider,
    modelHold?: ModelHold,
    reserved: ReadonlySet<string> = new Set(),
  ) {
    return (
      this.active < this.maxConcurrent &&
      scopes.every(
        (provider) =>
          (this.activeByProvider.get(provider) ?? 0) < maxPerProvider,
      ) &&
      (modelHold?.models ?? []).every((model) => {
        const held = this.heldModels.get(model);
        return (
          !reserved.has(model) &&
          (held === undefined || (!held.exclusive && !modelHold?.exclusive))
        );
      })
    );
  }

  drain() {
    while (this.active < this.maxConcurrent) {
      // A waiting exclusive hold reserves its models, so operations queued
      // after it cannot keep it waiting by overlapping one another.
      const reserved = new Set<string>();
      const index = this.pending.findIndex(
        ({ maxPerProvider, modelHold, scopes }) => {
          if (this.canStart(scopes, maxPerProvider, modelHold, reserved)) {
            return true;
          }
          if (modelHold?.exclusive) {
            for (const model of modelHold.models) reserved.add(model);
          }
          return false;
        },
      );
      if (index < 0) return;
      const [entry] = this.pending.splice(index, 1);
      this.start(entry);
    }
  }

  start({ modelHold, operation, reject, resolve, scopes }: PendingOperation) {
    this.active += 1;
    for (const provider of scopes) {
      this.activeByProvider.set(
        provider,
        (this.activeByProvider.get(provider) ?? 0) + 1,
      );
    }
    for (const model of modelHold?.models ?? []) {
      this.heldModels.set(model, {
        exclusive: modelHold?.exclusive === true,
        holders: (this.heldModels.get(model)?.holders ?? 0) + 1,
      });
    }
    Promise.resolve()
      .then(operation)
      .then(resolve, reject)
      .finally(() => {
        this.active -= 1;
        for (const provider of scopes) {
          const remaining = (this.activeByProvider.get(provider) ?? 1) - 1;
          if (remaining === 0) this.activeByProvider.delete(provider);
          else this.activeByProvider.set(provider, remaining);
        }
        for (const model of modelHold?.models ?? []) {
          const held = this.heldModels.get(model);
          if (held === undefined || held.holders <= 1) {
            this.heldModels.delete(model);
          } else {
            this.heldModels.set(model, { ...held, holders: held.holders - 1 });
          }
        }
        this.drain();
      });
  }
}

export { ProviderAwareScheduler };
