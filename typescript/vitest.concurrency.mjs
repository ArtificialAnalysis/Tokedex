/** The `AA_TEST_CONCURRENCY` worker cap: unset is Vitest's default; anything but a positive integer is refused. */
export function testConcurrency() {
  const configured = process.env.AA_TEST_CONCURRENCY;
  if (configured === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(configured) || !Number.isSafeInteger(Number(configured))) {
    throw new Error('AA_TEST_CONCURRENCY must be a positive integer');
  }
  return Number(configured);
}
