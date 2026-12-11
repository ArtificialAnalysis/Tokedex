// Real offline clients are separate processes. A few per Vitest worker lets the
// gateway keep serving while another cell is starting its client.
import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { runOptions } from '../../vitest.shared.ts';

const parallelism = Number(process.env.AA_TEST_CONCURRENCY ?? availableParallelism());
const part = Number(process.env.TOKEDEX_GROUP_REPLAY_PART ?? 0);
const parts = Number(process.env.TOKEDEX_GROUP_REPLAY_PARTS ?? 1);
if (!Number.isSafeInteger(parts) || !Number.isSafeInteger(part) || part < 0 || part >= parts) throw new Error('Invalid replay partition');
const workers = Math.max(1, Math.ceil(parallelism / 4));

export default defineConfig({
  test: {
    ...runOptions,
    maxWorkers: workers, maxConcurrency: Math.min(4, parallelism),
    testTimeout: 300_000, hookTimeout: 300_000,
    projects: Array.from({ length: workers }, (_, shard) => ({
      extends: true,
      test: { name: `isolated-agent-groups-${shard + 1}`, include: ['test/isolated-agent-groups.test.mjs'], provide: { shard: part * workers + shard, workers: parts * workers } },
    })),
  },
});
