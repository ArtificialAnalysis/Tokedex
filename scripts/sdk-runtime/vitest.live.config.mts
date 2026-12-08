// The live provider tests (live/providers.test.mjs; CONTRIBUTING.md, "Live
// provider tests"), a Vitest project of their own so the SDK runtime units
// (vitest.config.mts) never call a provider. From typescript/:
//
//   pnpm exec vitest run --config ../scripts/sdk-runtime/vitest.live.config.mts
//
// replays recorded answers; TOKEDEX_LIVE=live calls the providers. One test
// per cell, run concurrently within the file (TOKEDEX_LIVE_CONCURRENCY, 8 by
// default). TOKEDEX_LIVE_REPORT names a JSON report for live-ledger.mjs.
//
// Like the endpoint harness's live config, it stands apart from the shared
// preset (typescript/vitest.shared.ts): that preset's setup traps every
// non-loopback fetch, which is right for every other test and wrong for the
// one entrypoint that is meant to call providers.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manualVitestOptions } from '../../typescript/vitest.manual.mjs';

const concurrency = Number(process.env.TOKEDEX_LIVE_CONCURRENCY ?? 8);
if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('TOKEDEX_LIVE_CONCURRENCY must be a positive integer');
const report = process.env.TOKEDEX_LIVE_REPORT;

export default {
  root: dirname(fileURLToPath(import.meta.url)),
  // Keys come from the environment or TOKEDEX_LIVE_SECRETS_FILE, never a dotenv file.
  envDir: false,
  test: {
    ...manualVitestOptions,
    name: 'sdk-runtime-live',
    include: ['live/*.test.mjs'],
    pool: 'forks',
    // The cells share one process: its consumers and its per-provider limit.
    fileParallelism: false,
    maxConcurrency: concurrency,
    // A cell retries what another attempt could fix itself (live-cell.mjs); a
    // framework retry would repeat every failure, a refused request included.
    retry: 0,
    // A hang ceiling, not a speed watchdog. A cell waits for its provider's slot inside its test, then
    // may take four attempts of TOKEDEX_LIVE_TIMEOUT_MS each, so it sits well above both and below the job's cap.
    testTimeout: 45 * 60_000,
    hookTimeout: 300_000,
    passWithNoTests: false,
    reporters: [
      'default',
      ...(report === undefined ? [] : ['json']),
      ...(process.env.GITHUB_STEP_SUMMARY ? [fileURLToPath(new URL('../../typescript/scripts/flaky-retry-reporter.ts', import.meta.url))] : []),
    ],
    ...(report === undefined ? {} : { outputFile: { json: report } }),
    // Built workspace packages load natively, as in the shared preset, so a
    // test and the code under it share one instance of each package.
    server: { deps: { external: [/\/typescript\/packages\/(?:providers\/)?[^/]+\/dist\//] } },
  },
};
