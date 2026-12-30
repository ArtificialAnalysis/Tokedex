// The passes of a live run: every cell once, then one retry pass for the cells a
// provider outage failed. live/providers.test.mjs reports each cell's outcome as
// its own Vitest test.
import { describeOutcome, isProviderOutage, providerLimiter } from './live-cell.mjs';

/**
 * What the retry pass may spend on a surface. A short outage is over by the end
 * of the run; a long one must neither double the run's calls nor outlast its
 * job. Past any of these limits, a cell fails with the outage it met.
 */
export const OUTAGE_RETRY = Object.freeze({
  // More failures than this, or than this share of the run's cells, is a long outage: none is retried.
  maxCells: 50, maxShare: 0.25,
  // The pass starts only this soon after the run did, and what it has not finished in this long is stopped and fails.
  // Both fit under the suite's test timeout, and that under the job's (vitest.live.config.mts, live.yml).
  startWithinMs: 45 * 60_000, finishWithinMs: 10 * 60_000,
});

/** Whether an outage is all that failed a cell. A reply that disagreed with a reviewed fact is evidence, which a retry must not hide. */
const failedByOutage = (record) => !['passed', 'capacity', 'provider-unavailable'].includes(record.disposition)
  && record.attempts.length > 0 && isProviderOutage(record.attempts.at(-1)) && !record.attempts.some((attempt) => attempt.fact === 'disagrees');

/** Resolves with `value` after `ms`, without keeping the process alive for it. */
const after = (ms, value) => new Promise((resolve) => { setTimeout(resolve, ms, value).unref(); });

/**
 * Call `run(job, { retry })` for every job, `concurrency` at a time and
 * `perProvider` at a time per provider, in the given order, then once more for each that a provider outage failed.
 * `dispatch(job)` gives the cell to call at that moment, because a retirement
 * cutoff can move a job to another provider while it waits for a slot. Returns
 * each job's record, as a promise, by job id. Only a retry that passes changes
 * the outcome: the record is then the retry's, with every attempt, and `outage`
 * says what it met first. Any other keeps its failure, and `retryNote` says
 * what became of the retry. A retry also gets a `signal`, which aborts when the
 * pass closes: `run` must then stop its calls and make no more.
 */
export function runPasses(jobs, { run, dispatch = (job) => job.cell, concurrency, perProvider, limits = OUTAGE_RETRY }) {
  const slots = providerLimiter(concurrency);
  const providerSlots = providerLimiter(perProvider);
  const inTurn = async (job, body) => {
    let { providerId } = job.cell;
    for (;;) {
      const called = await slots('run', () => providerSlots(providerId, async () => {
        const cell = dispatch(job);
        if (cell.providerId === providerId) return { result: await body({ ...job, cell }) };
        // Give this provider's slot back and wait for one of the new provider's.
        providerId = cell.providerId;
        return undefined;
      }));
      if (called !== undefined) return called.result;
    }
  };
  const first = new Map(jobs.map((job) => [job.id, inTurn(job, (due) => run(due, { retry: false }))]));
  const refusal = Promise.race([
    Promise.allSettled(first.values()).then((settled) => {
      const failed = settled.filter((result) => result.status === 'fulfilled' && failedByOutage(result.value)).length;
      const most = Math.min(limits.maxCells, Math.ceil(jobs.length * limits.maxShare));
      return failed > most ? `provider outages failed ${failed} tests, more than the ${most} this run may retry` : undefined;
    }),
    after(limits.startWithinMs, 'the run had no time left for a retry'),
  ]);
  const pass = new AbortController();
  // Listens before any retry does, so a test settles on the pass closing and not on what its stopped retry reports.
  const closed = new Promise((resolve) => { pass.signal.addEventListener('abort', () => resolve(), { once: true }); });
  let closing;
  const outcome = async (job) => {
    const record = await first.get(job.id);
    if (!failedByOutage(record)) return record;
    const refused = await refusal;
    if (refused !== undefined) return { ...record, retryNote: `not retried at the end of the run: ${refused}` };
    closing ??= after(limits.finishWithinMs).then(() => pass.abort(new Error('the retry pass closed')));
    // A cancelled native consumer may never return an output. Snapshot
    // the last transport events without waiting for it or changing the result.
    let pending;
    const options = { retry: true, signal: pass.signal, onPending: (snapshot) => { pending = snapshot; } };
    const again = await Promise.race([closed, inTurn(job, (due) => pass.signal.aborted ? undefined : run(due, options))]);
    if (again === undefined) return { ...record, ...(pending && { retryAttempts: [{ transport: pending() }] }),
      retryNote: 'the retry pass at the end of the run closed before this test finished' };
    if (again.disposition !== 'passed') return { ...record, retryAttempts: again.attempts, retryNote: `retried at the end of the run: ${describeOutcome(again)}` };
    return { ...again, attempts: [...record.attempts, ...again.attempts], outage: describeOutcome(record) };
  };
  return new Map(jobs.map((job) => {
    const result = outcome(job);
    // The test that awaits this reports a rejection, and may start after it.
    result.catch(() => {});
    return [job.id, result];
  }));
}
