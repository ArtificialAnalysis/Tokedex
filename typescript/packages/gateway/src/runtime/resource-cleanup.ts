/** Run every owned resource step in order, without flattening failures. */
export function resourceCleanup(steps: readonly (() => unknown | Promise<unknown>)[], message: string) {
  const failures = async (closes = steps): Promise<unknown[]> => {
    const errors: unknown[] = [];
    for (const step of closes) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    return errors;
  };
  return {
    async failedStartup(original: unknown): Promise<never> {
      const errors = await failures();
      if (errors.length === 0) throw original;
      throw new AggregateError([original, ...errors], `${message} startup cleanup failed`);
    },
    async close(httpClose?: () => Promise<void>): Promise<void> {
      const errors = await failures(httpClose === undefined ? steps : [httpClose, ...steps]);
      if (errors.length > 0) throw new AggregateError(errors, `${message} cleanup failed`);
    },
  };
}
