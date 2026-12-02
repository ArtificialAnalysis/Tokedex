// Limits only, so vitest.live.config.ts can import them without pulling in the
// scheduler at config-load time.
const ENDPOINT_CONCURRENCY = Object.freeze({
  maxConcurrent: 6,
  maxPerProvider: 3,
  maxPerProviderMultiTurn: 2,
});

export { ENDPOINT_CONCURRENCY };
