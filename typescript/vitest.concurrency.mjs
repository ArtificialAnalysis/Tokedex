import { availableParallelism } from 'node:os';

/**
 * How many workers a local test run starts: `AA_TEST_CONCURRENCY`, which must
 * be a positive integer, or a quarter of the cores (at least two), because
 * several checkouts often test at once on one computer. A CI runner has its
 * computer to itself, so there an unset variable leaves the test runner's own
 * default.
 */
export function testConcurrency({ env = process.env, cores = availableParallelism() } = {}) {
  const configured = env.AA_TEST_CONCURRENCY;
  if (configured === undefined) return env.CI ? undefined : Math.max(2, Math.floor(cores / 4));
  if (!/^[1-9]\d*$/u.test(configured) || !Number.isSafeInteger(Number(configured))) {
    throw new Error('AA_TEST_CONCURRENCY must be a positive integer');
  }
  return Number(configured);
}
