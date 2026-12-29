// The live provider tests (live/providers.test.mjs; CONTRIBUTING.md, "Live
// provider tests"), a Vitest project of their own so the SDK runtime units
// (vitest.config.mts) never call a provider. From typescript/:
//
//   pnpm exec vitest run --config ../scripts/sdk-runtime/vitest.live.config.mts
//
// replays recorded answers; TOKEDEX_LIVE=live calls the providers. One test
// per cell. TOKEDEX_LIVE_REPORT names a JSON report for live-ledger.mjs.
//
// Like the endpoint harness's live config, it stands apart from the shared
// preset (typescript/vitest.shared.ts): that preset's setup traps every
// non-loopback fetch, which is right for every other test and wrong for the
// one entrypoint that is meant to call providers.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manualVitestOptions } from '../../typescript/vitest.manual.mjs';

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
    // Every test starts at once and waits for its cell: the suite itself limits
    // the calls in flight (TOKEDEX_LIVE_CONCURRENCY), and a cell waiting for
    // the retry pass must not hold a slot.
    maxConcurrency: Number.MAX_SAFE_INTEGER,
    // A cell retries what another attempt could fix itself (live-cell.mjs), and
    // the run retries a provider outage (live-passes.mjs); a framework retry
    // would repeat every failure, a refused request included.
    retry: 0,
    // A hang ceiling, not a speed watchdog. A test waits for the whole run at most, so it sits above
    // the time the run and its retry pass may take (live-passes.mjs `OUTAGE_RETRY`) and below the job's cap.
    testTimeout: 60 * 60_000,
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
